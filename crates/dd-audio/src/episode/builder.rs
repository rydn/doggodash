//! Turns per-window scores into bark episodes.
//!
//! Times are window centres (`start_ms + 487`); each window owns `[centre-240, centre+240)`.
//! - A window is positive when any enabled kind's score reaches its threshold (a gated window
//!   never is).
//! - Idle → Open when at least `open_windows` of the last `open_of` windows are positive.
//!   The episode starts at the owned hop of the first positive window of that set, and
//!   `Started` is emitted with a new UUID v7. With 3 of 5 the positive extent is at least
//!   1.44 s, so episodes under 1 s cannot happen.
//! - Open → Closing after `close_quiet_ms` without a positive window; Closing → Open on a
//!   positive window within `merge_gap_ms` of the last positive one; the episode ends (Quiet)
//!   once `max(close_quiet_ms, merge_gap_ms)` passes without one.
//! - The end is always the owned hop of the last positive window.
//! - A positive window that would take the episode past `max_episode_ms` ends it
//!   (`MaxDuration`) and opens a continuation at once (`continuation_of` set).
//! - A gap of more than 2 s between windows counts as negative windows (an open episode whose
//!   quiet time runs out in the gap ends Quiet before the next window); a gap of
//!   `merge_gap_ms` or more (or time going backwards) ends the episode with `StreamLost`.
//! - [`EpisodeBuilder::finish`] ends it for pause, disable, a URL change, shutdown or stream
//!   loss.

use std::collections::VecDeque;

use uuid::Uuid;

use crate::model::{Kind, KindScores};

use super::summary::{
    CENTRE_OFFSET_MS, EndReason, EpisodeMeta, EpisodeSummary, HALF_HOP_MS, HOP_MS, WindowRecord,
    dominant_kind, summarise,
};

/// A window-time gap above this counts as missing (negative) windows.
pub const GAP_MS: i64 = 2000;

/// Per-kind score thresholds (0..1).
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct KindThresholds {
    pub bark: f32,
    pub howl: f32,
    pub whine: f32,
    pub growl: f32,
}

impl Default for KindThresholds {
    /// The settings defaults (design 5).
    fn default() -> Self {
        Self {
            bark: 0.35,
            howl: 0.30,
            whine: 0.30,
            growl: 0.30,
        }
    }
}

impl KindThresholds {
    pub const fn get(&self, kind: Kind) -> f32 {
        match kind {
            Kind::Bark => self.bark,
            Kind::Howl => self.howl,
            Kind::Whine => self.whine,
            Kind::Growl => self.growl,
        }
    }

    pub const fn set(&mut self, kind: Kind, value: f32) {
        match kind {
            Kind::Bark => self.bark = value,
            Kind::Howl => self.howl = value,
            Kind::Whine => self.whine = value,
            Kind::Growl => self.growl = value,
        }
    }
}

/// Episode rules (per camera; from `DetectionSettings.audio`).
#[derive(Clone, Debug, PartialEq)]
pub struct EpisodeParams {
    pub thresholds: KindThresholds,
    /// Enabled kinds; the others never make a window positive.
    pub kinds: Vec<Kind>,
    pub open_windows: u32,
    pub open_of: u32,
    pub close_quiet_ms: u32,
    pub merge_gap_ms: u32,
    pub max_episode_ms: u32,
}

impl Default for EpisodeParams {
    fn default() -> Self {
        Self {
            thresholds: KindThresholds::default(),
            kinds: Kind::ALL.to_vec(),
            open_windows: 3,
            open_of: 5,
            close_quiet_ms: 4000,
            merge_gap_ms: 5000,
            max_episode_ms: 1_800_000,
        }
    }
}

impl EpisodeParams {
    /// Whether any enabled kind reaches its threshold.
    pub fn is_positive(&self, scores: &KindScores) -> bool {
        self.kinds
            .iter()
            .any(|&k| scores.get(k) >= self.thresholds.get(k))
    }
}

/// One scored (or gated) window.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct WindowResult {
    /// Wall clock of the patch's first sample.
    pub start_ms: i64,
    /// All zero when gated.
    pub scores: KindScores,
    pub gated: bool,
    /// Onsets inside the window's owned hop.
    pub onsets: u32,
    /// Loudest frame of the patch, dBFS.
    pub peak_db: f32,
}

impl WindowResult {
    pub const fn centre_ms(&self) -> i64 {
        self.start_ms + CENTRE_OFFSET_MS
    }
}

/// What the builder reports.
#[derive(Clone, Debug, PartialEq)]
pub enum EpisodeEvent {
    Started {
        id: Uuid,
        camera_id: String,
        start_ms: i64,
        kind: Kind,
        continuation_of: Option<Uuid>,
    },
    Ended(EpisodeSummary),
}

#[derive(Debug)]
enum Slot {
    Window(WindowRecord),
    /// A window lost in a stream gap (counts as negative).
    Missing,
}

#[derive(Debug)]
struct OpenEpisode {
    id: Uuid,
    continuation_of: Option<Uuid>,
    start_ms: i64,
    /// From the first positive window on, trailing negatives included.
    records: Vec<WindowRecord>,
    last_positive_ms: i64,
    closing: bool,
}

/// One camera's episode state machine.
#[derive(Debug)]
pub struct EpisodeBuilder {
    camera_id: String,
    params: EpisodeParams,
    recent: VecDeque<Slot>,
    last_centre_ms: Option<i64>,
    open: Option<OpenEpisode>,
}

impl EpisodeBuilder {
    pub fn new(camera_id: impl Into<String>, params: EpisodeParams) -> Self {
        Self {
            camera_id: camera_id.into(),
            params,
            recent: VecDeque::new(),
            last_centre_ms: None,
            open: None,
        }
    }

    pub fn params(&self) -> &EpisodeParams {
        &self.params
    }

    /// New rules; an open episode continues under them.
    pub fn set_params(&mut self, params: EpisodeParams) {
        self.params = params;
        while self.recent.len() > self.open_of() {
            self.recent.pop_front();
        }
    }

    /// The open (or closing) episode, if any.
    pub fn open_id(&self) -> Option<Uuid> {
        self.open.as_ref().map(|e| e.id)
    }

    /// Whether the open episode is in its quiet tail (no positive for `close_quiet_ms`).
    pub fn is_closing(&self) -> bool {
        self.open.as_ref().is_some_and(|e| e.closing)
    }

    fn open_of(&self) -> usize {
        self.params.open_of.max(1) as usize
    }

    /// Feeds the next window (in time order).
    pub fn push(&mut self, w: &WindowResult, out: &mut Vec<EpisodeEvent>) {
        let centre = w.centre_ms();
        let record = WindowRecord {
            centre_ms: centre,
            scores: w.scores,
            positive: !w.gated && self.params.is_positive(&w.scores),
            onsets: w.onsets,
            peak_db: w.peak_db,
        };
        if let Some(last) = self.last_centre_ms {
            let gap = centre - last;
            if gap <= 0 || gap >= i64::from(self.params.merge_gap_ms) {
                self.end(EndReason::StreamLost, out);
            } else if gap > GAP_MS {
                let hop = i64::from(HOP_MS);
                let missing = usize::try_from((gap + hop / 2) / hop - 1).unwrap_or(0);
                for _ in 0..missing.min(self.open_of()) {
                    self.push_recent(Slot::Missing);
                }
            }
        }
        self.last_centre_ms = Some(centre);

        let quiet_end = i64::from(self.params.close_quiet_ms.max(self.params.merge_gap_ms));
        // Windows lost in a gap count as negatives: when the quiet time ran out during the gap,
        // the episode ended there, and this window starts from Idle.
        if self
            .open
            .as_ref()
            .is_some_and(|ep| centre - ep.last_positive_ms >= quiet_end)
        {
            self.end(EndReason::Quiet, out);
        }
        if self.open.is_none() {
            self.push_recent(Slot::Window(record));
            self.try_open(out);
            return;
        }
        let close_quiet = i64::from(self.params.close_quiet_ms);
        let max_ms = i64::from(self.params.max_episode_ms);
        let Some(ep) = self.open.as_mut() else { return };
        if record.positive {
            if centre + HALF_HOP_MS - ep.start_ms > max_ms {
                let old = ep.id;
                self.end(EndReason::MaxDuration, out);
                self.start(vec![record], Some(old), out);
            } else {
                ep.records.push(record);
                ep.last_positive_ms = centre;
                ep.closing = false;
            }
        } else {
            ep.records.push(record);
            if centre - ep.last_positive_ms >= close_quiet {
                ep.closing = true;
            }
        }
    }

    /// Ends the open episode (if any) with `reason` and forgets the recent windows, so the next
    /// window starts from Idle with no history.
    pub fn finish(&mut self, reason: EndReason, out: &mut Vec<EpisodeEvent>) {
        self.end(reason, out);
        self.last_centre_ms = None;
    }

    fn push_recent(&mut self, slot: Slot) {
        if self.recent.len() >= self.open_of() {
            self.recent.pop_front();
        }
        self.recent.push_back(slot);
    }

    fn try_open(&mut self, out: &mut Vec<EpisodeEvent>) {
        let positives = self
            .recent
            .iter()
            .filter(|s| matches!(s, Slot::Window(r) if r.positive))
            .count();
        if positives < self.params.open_windows.max(1) as usize {
            return;
        }
        let records: Vec<WindowRecord> = self
            .recent
            .drain(..)
            .filter_map(|s| match s {
                Slot::Window(r) => Some(r),
                Slot::Missing => None,
            })
            .skip_while(|r| !r.positive)
            .collect();
        self.start(records, None, out);
    }

    /// Opens an episode on `records` (the first one positive).
    fn start(
        &mut self,
        records: Vec<WindowRecord>,
        continuation_of: Option<Uuid>,
        out: &mut Vec<EpisodeEvent>,
    ) {
        let first = records[0].centre_ms;
        let last_positive_ms = records
            .iter()
            .rev()
            .find(|r| r.positive)
            .map_or(first, |r| r.centre_ms);
        let ep = OpenEpisode {
            id: Uuid::now_v7(),
            continuation_of,
            start_ms: first - HALF_HOP_MS,
            records,
            last_positive_ms,
            closing: false,
        };
        out.push(EpisodeEvent::Started {
            id: ep.id,
            camera_id: self.camera_id.clone(),
            start_ms: ep.start_ms,
            kind: dominant_kind(&ep.records, &self.params.kinds),
            continuation_of,
        });
        self.open = Some(ep);
    }

    fn end(&mut self, reason: EndReason, out: &mut Vec<EpisodeEvent>) {
        self.recent.clear();
        let Some(ep) = self.open.take() else { return };
        let meta = EpisodeMeta {
            id: ep.id,
            camera_id: &self.camera_id,
            continuation_of: ep.continuation_of,
            kinds: &self.params.kinds,
            end_reason: reason,
        };
        if let Some(summary) = summarise(&meta, &ep.records) {
            out.push(EpisodeEvent::Ended(summary));
        }
    }
}
