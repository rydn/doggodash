//! The per-camera audio analyser: PCM chunks → log-mel frames → gated patches → episodes.
//!
//! It works in two steps so the `dd-audio` thread can batch inference across cameras:
//! 1. [`Analyser::push_chunk`] runs the DSP, the gate and the onset detector, and returns one
//!    [`PendingPatch`] per completed patch (every 480 ms of audio), with `infer` set when the
//!    gate is open or an episode is open or closing.
//! 2. The caller scores the patches with `infer = true` and calls [`Analyser::on_scores`] for
//!    EVERY pending patch, in `seq` order (`None` for a gated patch). That feeds the episode
//!    builder, which returns the episode events.
//!
//! Timing: a run starts at the first chunk after a reset (the first chunk, a discontinuity or
//! [`Analyser::finish`]); frame `i` of a run starts at `run_start_ms + 10·i`, so a patch's
//! `start_ms` is the wall clock of its first sample. Chunks within a run are taken as
//! contiguous for the DSP; the reader marks a dropped chunk as a discontinuity on the next one.
//! The chunk stamps (the reader's drift-corrected clock) still steer the times: when a chunk's
//! stamp is more than [`RESYNC_MS`] away from the sample count's time, `run_start_ms` moves by
//! the difference (camera clock skew, audio lost upstream). Moving forward is immediate; moving
//! back (also at a discontinuity) never puts a patch less than half a hop after the previous
//! one, so a small backwards step slews over a few windows instead of ending the episode. A
//! step back of more than [`MAX_BACK_SLEW_MS`] is a clock jump and is taken as is.

use std::collections::VecDeque;
use std::sync::Arc;

use crate::dsp::{
    Gate, GateParams, HOP, MelFrame, MelSpec, MelStream, OnsetDetector, PATCH_HOP, Patch, Patcher,
    SAMPLE_RATE,
};
use crate::episode::{
    CENTRE_OFFSET_MS, EndReason, EpisodeBuilder, EpisodeEvent, EpisodeParams, HALF_HOP_MS,
    WindowResult,
};
use crate::model::TagOutput;

/// Duration of one mel frame hop in ms.
const FRAME_MS: i64 = 10;
const _: () = assert!(HOP as u64 * 1000 == 10 * SAMPLE_RATE as u64);
/// An onset is timed at the centre of its 25 ms frame.
const FRAME_CENTRE_MS: i64 = 12;
/// Frames per level block (100 ms) and blocks kept (60 s) for `level_dbfs_p50`.
const LEVEL_BLOCK_FRAMES: u32 = 10;
const LEVEL_BLOCKS: usize = 600;
/// A chunk stamp further than this from the sample count's time re-anchors the run.
pub const RESYNC_MS: i64 = 250;
/// A backwards step up to this is slewed (patches stay at least half a hop apart); a larger one
/// is a clock jump and is applied at once.
pub const MAX_BACK_SLEW_MS: i64 = 2000;

/// A patch waiting for its score.
#[derive(Debug, Clone)]
pub struct PendingPatch {
    pub camera_id: Arc<str>,
    /// Per-analyser sequence number; `on_scores` must be called in this order.
    pub seq: u64,
    pub patch: Patch,
    /// Wall clock of the patch's first sample.
    pub start_ms: i64,
    /// Run the tagger (gate open, or an episode open or closing). When false the caller
    /// passes `None` to `on_scores`.
    pub infer: bool,
}

/// Counters for health.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct AnalyserStats {
    pub windows: u64,
    pub gated: u64,
    pub positives: u64,
    /// Median of the 100 ms mean frame energy over the last 60 s, dBFS.
    pub level_dbfs_p50: Option<f32>,
    /// The gate's 60 s noise floor, dBFS.
    pub floor_db: f32,
}

#[derive(Debug, Clone, Copy)]
struct PendingMeta {
    seq: u64,
    start_ms: i64,
    onsets: u32,
    peak_db: f32,
}

/// 60 s of 100 ms mean energies.
#[derive(Debug, Default)]
struct LevelTracker {
    blocks: VecDeque<f32>,
    sum: f32,
    n: u32,
}

impl LevelTracker {
    fn observe(&mut self, energy_db: f32) {
        self.sum += energy_db;
        self.n += 1;
        if self.n < LEVEL_BLOCK_FRAMES {
            return;
        }
        if self.blocks.len() == LEVEL_BLOCKS {
            self.blocks.pop_front();
        }
        self.blocks.push_back(self.sum / self.n as f32);
        self.sum = 0.0;
        self.n = 0;
    }

    fn p50(&self) -> Option<f32> {
        if self.blocks.is_empty() {
            return None;
        }
        let mut sorted: Vec<f32> = self.blocks.iter().copied().collect();
        let mid = sorted.len() / 2;
        Some(*sorted.select_nth_unstable_by(mid, f32::total_cmp).1)
    }
}

/// One camera's analyser.
pub struct Analyser {
    camera_id: Arc<str>,
    stream: MelStream,
    patcher: Patcher,
    gate: Gate,
    onset: OnsetDetector,
    builder: EpisodeBuilder,
    /// Wall clock of the first sample of the current run; `None` resets on the next chunk.
    run_start_ms: Option<i64>,
    /// Samples pushed in the current run.
    samples_in_run: u64,
    /// First frame of the next patch of the current run.
    next_patch_frame: u64,
    /// Start of the last patch handed out since the last `finish`.
    last_patch_start_ms: Option<i64>,
    samples: Vec<f32>,
    frames: Vec<MelFrame>,
    /// Onset times (frame centres) not yet assigned to a window.
    onsets_ms: VecDeque<i64>,
    pending: VecDeque<PendingMeta>,
    next_seq: u64,
    level: LevelTracker,
    stats: AnalyserStats,
    last_window: Option<WindowResult>,
}

impl Analyser {
    pub fn new(
        camera_id: &str,
        spec: Arc<MelSpec>,
        gate: GateParams,
        params: EpisodeParams,
    ) -> Self {
        Self {
            camera_id: Arc::from(camera_id),
            stream: MelStream::new(spec),
            patcher: Patcher::new(),
            gate: Gate::new(gate),
            onset: OnsetDetector::new(),
            builder: EpisodeBuilder::new(camera_id, params),
            run_start_ms: None,
            samples_in_run: 0,
            next_patch_frame: 0,
            last_patch_start_ms: None,
            samples: Vec::new(),
            frames: Vec::new(),
            onsets_ms: VecDeque::new(),
            pending: VecDeque::new(),
            next_seq: 0,
            level: LevelTracker::default(),
            stats: AnalyserStats::default(),
            last_window: None,
        }
    }

    pub fn camera_id(&self) -> &Arc<str> {
        &self.camera_id
    }

    /// The open (or closing) episode, if any.
    pub fn open_episode(&self) -> Option<uuid::Uuid> {
        self.builder.open_id()
    }

    /// The window most recently fed to the episode builder (for replay output).
    pub fn last_window(&self) -> Option<&WindowResult> {
        self.last_window.as_ref()
    }

    /// Runs the DSP over a chunk of 16 kHz mono PCM. `start_ms` is the wall clock of its first
    /// sample; it starts a new run when `discontinuity` is set or after a reset, and otherwise
    /// re-anchors the run when it is more than [`RESYNC_MS`] off (see the module docs). Completed
    /// patches go to `ready`. `out` is unused today (episodes only change in `on_scores`) and is
    /// kept so callers have one shape for both steps.
    pub fn push_chunk(
        &mut self,
        start_ms: i64,
        samples: &[i16],
        discontinuity: bool,
        ready: &mut Vec<PendingPatch>,
        _out: &mut Vec<EpisodeEvent>,
    ) {
        if discontinuity || self.run_start_ms.is_none() {
            self.stream.reset();
            self.patcher.reset();
            self.onset.reset();
            self.onsets_ms.clear();
            self.samples_in_run = 0;
            self.next_patch_frame = 0;
            self.run_start_ms = Some(self.anchor(start_ms));
        } else if let Some(run_start) = self.run_start_ms {
            let drift = start_ms - (run_start + samples_ms(self.samples_in_run));
            if drift.abs() > RESYNC_MS {
                self.run_start_ms = Some(self.anchor(run_start + drift));
            }
        }
        self.samples_in_run += samples.len() as u64;
        let run_start = self.run_start_ms.unwrap_or(start_ms);
        self.samples.clear();
        self.samples
            .extend(samples.iter().map(|&s| f32::from(s) / 32768.0));
        self.frames.clear();
        self.stream.push(&self.samples, &mut self.frames);

        let active = self.builder.open_id().is_some();
        for f in &self.frames {
            self.gate.observe(f);
            self.level.observe(f.energy_db);
            let frame_ms = run_start + frame_offset_ms(f.index);
            if self.onset.push(f) {
                self.onsets_ms.push_back(frame_ms + FRAME_CENTRE_MS);
            }
            let Some(patch) = self.patcher.push(f) else {
                continue;
            };
            let patch_start = run_start + frame_offset_ms(patch.first_frame);
            let centre = patch_start + CENTRE_OFFSET_MS;
            let (lo, hi) = (centre - HALF_HOP_MS, centre + HALF_HOP_MS);
            let onsets = self
                .onsets_ms
                .iter()
                .filter(|&&t| t >= lo && t < hi)
                .count();
            // The next window owns time from `hi` on.
            while self.onsets_ms.front().is_some_and(|&t| t < hi) {
                self.onsets_ms.pop_front();
            }
            self.next_patch_frame = patch.first_frame + PATCH_HOP as u64;
            self.last_patch_start_ms = Some(patch_start);
            let seq = self.next_seq;
            self.next_seq += 1;
            self.pending.push_back(PendingMeta {
                seq,
                start_ms: patch_start,
                onsets: u32::try_from(onsets).unwrap_or(u32::MAX),
                peak_db: patch.max_energy_db,
            });
            let infer = active || self.gate.open(&patch);
            ready.push(PendingPatch {
                camera_id: Arc::clone(&self.camera_id),
                seq,
                patch,
                start_ms: patch_start,
                infer,
            });
        }
    }

    /// The score of pending patch `seq` (`None` = gated, counted as a negative window). Calls
    /// must follow `seq` order; a `seq` that is not pending (e.g. after `finish`) is ignored.
    pub fn on_scores(&mut self, seq: u64, scores: Option<TagOutput>, out: &mut Vec<EpisodeEvent>) {
        while self.pending.front().is_some_and(|m| m.seq < seq) {
            // A skipped patch: the caller broke the contract; drop it rather than misalign.
            self.pending.pop_front();
        }
        let Some(meta) = self.pending.front().copied().filter(|m| m.seq == seq) else {
            return;
        };
        self.pending.pop_front();
        let gated = scores.is_none();
        let window = WindowResult {
            start_ms: meta.start_ms,
            scores: scores.map(|s| s.kinds).unwrap_or_default(),
            gated,
            onsets: meta.onsets,
            peak_db: meta.peak_db,
        };
        self.stats.windows += 1;
        if gated {
            self.stats.gated += 1;
        } else if self.builder.params().is_positive(&window.scores) {
            self.stats.positives += 1;
        }
        self.builder.push(&window, out);
        self.last_window = Some(window);
    }

    /// Ends any open episode with `reason` and drops unscored patches. The next chunk starts a
    /// new run.
    pub fn finish(&mut self, reason: EndReason, out: &mut Vec<EpisodeEvent>) {
        self.builder.finish(reason, out);
        self.pending.clear();
        self.run_start_ms = None;
        self.last_patch_start_ms = None;
    }

    /// `run_start` for a run anchored at `wanted`, moved forward if needed so the next patch
    /// starts at least half a hop after the last one (unless time jumped back too far).
    fn anchor(&self, wanted: i64) -> i64 {
        let Some(last) = self.last_patch_start_ms else {
            return wanted;
        };
        let next = wanted + frame_offset_ms(self.next_patch_frame);
        let floor = last + HALF_HOP_MS;
        if next < floor && next > last - MAX_BACK_SLEW_MS {
            wanted + (floor - next)
        } else {
            wanted
        }
    }

    pub fn set_params(&mut self, gate: GateParams, params: EpisodeParams) {
        self.gate.set_params(gate);
        self.builder.set_params(params);
    }

    pub fn stats(&self) -> AnalyserStats {
        AnalyserStats {
            level_dbfs_p50: self.level.p50(),
            floor_db: self.gate.floor_db(),
            ..self.stats
        }
    }
}

/// Duration of `n` samples in ms (rounded down).
fn samples_ms(n: u64) -> i64 {
    i64::try_from(n.saturating_mul(1000) / u64::from(SAMPLE_RATE)).unwrap_or(i64::MAX)
}

fn frame_offset_ms(index: u64) -> i64 {
    i64::try_from(index).unwrap_or(i64::MAX / FRAME_MS) * FRAME_MS
}
