//! The analyser end to end with the tone fake: synthetic marker bursts (the fake camera's bark
//! scene) give the expected episodes and bark counts, independent of chunking; the gate, finish
//! and discontinuities behave. Synthetic audio only.

use std::f32::consts::TAU;
use std::path::Path;
use std::sync::Arc;

use dd_audio::analyser::{Analyser, PendingPatch, RESYNC_MS};
use dd_audio::dsp::{GateParams, MelSpec, Patch, SAMPLE_RATE};
use dd_audio::episode::{EndReason, EpisodeEvent, EpisodeParams, EpisodeSummary};
use dd_audio::model::{Kind, Tagger, ToneTagger};

const T0: i64 = 1_700_000_000_000;
const RATE: usize = SAMPLE_RATE as usize;

/// Bout A and bout B of the fake camera's bark scene (seconds into the clip).
const BOUT_A: [usize; 6] = [10_000, 10_600, 11_200, 11_800, 12_400, 13_000];
const BOUT_B: [usize; 3] = [36_000, 36_600, 37_200];

/// Deterministic white noise (LCG) with the given rms.
fn noise(n: usize, rms: f32, seed: u32) -> Vec<f32> {
    let mut x = seed;
    // Uniform in [-a, a] has rms a / sqrt(3).
    let a = rms * 3f32.sqrt();
    (0..n)
        .map(|_| {
            x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((x >> 8) as f32 / (1 << 24) as f32 - 0.5) * 2.0 * a
        })
        .collect()
}

/// `ms` of -60 dBFS noise with 150 ms bursts of 1 kHz + 2 kHz (0.25 each, 8 ms ramps) starting
/// at `bursts` (ms).
fn scene(ms: usize, bursts: &[usize]) -> Vec<i16> {
    let n = ms * RATE / 1000;
    let mut x = noise(n, 0.001, 0x00c0_ffee);
    let len = RATE * 150 / 1000;
    let ramp = RATE * 8 / 1000;
    for &start in bursts {
        let s0 = start * RATE / 1000;
        for i in 0..len.min(n.saturating_sub(s0)) {
            let env = (i.min(len - 1 - i) as f32 / ramp as f32).min(1.0);
            let t = i as f32 / RATE as f32;
            x[s0 + i] += env * 0.25 * ((TAU * 1000.0 * t).sin() + (TAU * 2000.0 * t).sin());
        }
    }
    // Clamped to the i16 range first.
    #[allow(clippy::cast_possible_truncation)]
    x.iter()
        .map(|&v| (v * 32768.0).round().clamp(-32768.0, 32767.0) as i16)
        .collect()
}

struct Harness {
    analyser: Analyser,
    tagger: ToneTagger,
    events: Vec<EpisodeEvent>,
    ready: Vec<PendingPatch>,
    inferred: usize,
    patches: usize,
    /// Samples pushed in the current run.
    pushed: usize,
    run_start_ms: i64,
    /// Chunk stamps run this many ppm fast (the camera's clock is off).
    skew_ppm: i64,
    /// Added to chunk stamps (audio lost upstream without a discontinuity).
    offset_ms: i64,
    /// `(first_frame, start_ms)` of every patch handed out.
    patch_times: Vec<(u64, i64)>,
}

impl Harness {
    fn new() -> Self {
        Self::with(GateParams::default(), EpisodeParams::default())
    }

    fn with(gate: GateParams, params: EpisodeParams) -> Self {
        Self {
            analyser: Analyser::new("fake-1", Arc::new(MelSpec::yamnet()), gate, params),
            tagger: ToneTagger::new(1000.0),
            events: Vec::new(),
            ready: Vec::new(),
            inferred: 0,
            patches: 0,
            pushed: 0,
            run_start_ms: T0,
            skew_ppm: 0,
            offset_ms: 0,
            patch_times: Vec::new(),
        }
    }

    /// Pushes `samples` in chunks of the given sizes (cycled), scoring as the daemon would.
    fn feed(&mut self, samples: &[i16], chunk_sizes: &[usize]) {
        let mut pos = 0;
        let mut i = 0;
        while pos < samples.len() {
            let len = chunk_sizes[i % chunk_sizes.len()].min(samples.len() - pos);
            i += 1;
            let start_ms = self.stamp(self.pushed);
            self.analyser.push_chunk(
                start_ms,
                &samples[pos..pos + len],
                false,
                &mut self.ready,
                &mut self.events,
            );
            pos += len;
            self.pushed += len;
            self.score();
        }
    }

    /// Starts a new run at `start_ms` (a discontinuity) with the first chunk of `samples`.
    fn feed_after_discontinuity(&mut self, start_ms: i64, samples: &[i16]) {
        self.run_start_ms = start_ms;
        self.pushed = 0;
        let first = samples.len().min(1600);
        self.analyser.push_chunk(
            start_ms,
            &samples[..first],
            true,
            &mut self.ready,
            &mut self.events,
        );
        self.pushed = first;
        self.score();
        self.feed(&samples[first..], &[1600]);
    }

    /// The chunk stamp of sample `n` of the current run.
    fn stamp(&self, n: usize) -> i64 {
        let ms = i64::try_from(n * 1000 / RATE).unwrap();
        self.run_start_ms + self.offset_ms + ms + ms * self.skew_ppm / 1_000_000
    }

    fn score(&mut self) {
        let ready = std::mem::take(&mut self.ready);
        self.patch_times
            .extend(ready.iter().map(|p| (p.patch.first_frame, p.start_ms)));
        let to_infer: Vec<&Patch> = ready.iter().filter(|p| p.infer).map(|p| &p.patch).collect();
        let mut scores = self.tagger.infer(&to_infer).unwrap().into_iter();
        self.inferred += to_infer.len();
        self.patches += ready.len();
        for p in &ready {
            assert_eq!(&*p.camera_id, "fake-1");
            let s = if p.infer { scores.next() } else { None };
            self.analyser.on_scores(p.seq, s, &mut self.events);
        }
    }

    fn ended(&self) -> Vec<EpisodeSummary> {
        self.events
            .iter()
            .filter_map(|e| match e {
                EpisodeEvent::Ended(s) => Some(s.clone()),
                EpisodeEvent::Started { .. } => None,
            })
            .collect()
    }

    fn started(&self) -> usize {
        self.events
            .iter()
            .filter(|e| matches!(e, EpisodeEvent::Started { .. }))
            .count()
    }
}

fn bout_scene() -> Vec<i16> {
    let bursts: Vec<usize> = BOUT_A.iter().chain(&BOUT_B).copied().collect();
    scene(44_000, &bursts)
}

/// The summary without its random id, for comparing runs.
fn stable(s: &EpisodeSummary) -> EpisodeSummary {
    EpisodeSummary {
        id: uuid::Uuid::nil(),
        ..s.clone()
    }
}

#[test]
fn bark_scene_gives_two_episodes_with_the_right_counts() {
    let mut h = Harness::new();
    h.feed(&bout_scene(), &[1600]);
    let ended = h.ended();
    assert_eq!(h.started(), 2, "events: {:?}", h.events);
    assert_eq!(ended.len(), 2);

    let a = &ended[0];
    assert_eq!(a.end_reason, EndReason::Quiet);
    assert_eq!(a.kind, Kind::Bark);
    assert_eq!(a.bark_count, 6, "bout A: {a:?}");
    // The episode covers the bursts (10.0 to 13.15 s) within a window hop.
    assert!(
        a.start_ms >= T0 + 9_000 && a.start_ms <= T0 + 10_000,
        "{a:?}"
    );
    assert!(a.end_ms >= T0 + 13_150 && a.end_ms <= T0 + 14_200, "{a:?}");
    assert!(a.peak_score > 0.9 && a.confidence > 0.9);
    assert!(a.peak_dbfs > -20.0, "peak {}", a.peak_dbfs);
    assert!(a.clip_start_ms >= a.start_ms - 2000 && a.clip_end_ms <= a.end_ms + 2000);
    assert_eq!(u32::try_from(a.scores.bark.len()).unwrap(), a.windows);

    let b = &ended[1];
    assert_eq!(b.bark_count, 3, "bout B: {b:?}");
    assert!(
        b.start_ms >= T0 + 35_000 && b.start_ms <= T0 + 36_000,
        "{b:?}"
    );
    assert!(b.end_ms >= T0 + 37_350 && b.end_ms <= T0 + 38_400, "{b:?}");
    assert!(h.analyser.open_episode().is_none());

    let stats = h.analyser.stats();
    assert_eq!(usize::try_from(stats.windows).unwrap(), h.patches);
    // Noise at -60 dBFS is gated: most windows never reach the tagger.
    assert!(stats.gated > stats.windows / 2, "{stats:?}");
    assert_eq!(
        usize::try_from(stats.gated).unwrap(),
        h.patches - h.inferred
    );
    assert!(stats.positives >= 8 && stats.positives <= 20, "{stats:?}");
    let level = stats.level_dbfs_p50.unwrap();
    assert!((-65.0..-55.0).contains(&level), "level {level}");
    assert!(stats.floor_db < -55.0, "floor {}", stats.floor_db);
}

#[test]
fn the_result_does_not_depend_on_chunking() {
    let samples = bout_scene();
    let mut reference = Harness::new();
    reference.feed(&samples, &[1600]);
    let want: Vec<EpisodeSummary> = reference.ended().iter().map(stable).collect();
    assert_eq!(want.len(), 2);
    for sizes in [&[160][..], &[777, 1601, 33], &[16_000]] {
        let mut h = Harness::new();
        h.feed(&samples, sizes);
        let got: Vec<EpisodeSummary> = h.ended().iter().map(stable).collect();
        assert_eq!(got, want, "chunks {sizes:?}");
        // The gate is forced open from the chunk after an episode opens, so `gated` may differ
        // by a window or two with large chunks; everything else is identical.
        let (got, want) = (h.analyser.stats(), reference.analyser.stats());
        assert_eq!((got.windows, got.positives), (want.windows, want.positives));
        assert_eq!(
            (got.level_dbfs_p50, got.floor_db),
            (want.level_dbfs_p50, want.floor_db)
        );
        assert!(got.gated.abs_diff(want.gated) <= 4, "{got:?} vs {want:?}");
    }
}

#[test]
fn inference_is_forced_while_an_episode_is_open() {
    // An absurd gate threshold: only the forced inference of an open episode reaches the
    // tagger, and nothing opens without the gate.
    let gate = GateParams {
        gate_dbfs: 0.0,
        floor_margin_db: 200.0,
        flux_k: 1e9,
    };
    let mut h = Harness::with(gate, EpisodeParams::default());
    h.feed(&bout_scene(), &[1600]);
    assert_eq!(h.inferred, 0);
    assert_eq!(h.started(), 0);

    // With the default gate an episode opens; after that every window is inferred until it
    // ends, including the quiet tail the gate would drop.
    let mut h = Harness::new();
    let samples = scene(20_000, &BOUT_A);
    h.feed(&samples, &[1600]);
    let a = &h.ended()[0];
    let tail_windows = (a.end_ms + 5_000 - a.start_ms) / 480;
    assert!(
        i64::try_from(h.inferred).unwrap() >= tail_windows,
        "{} inferred, {tail_windows} expected",
        h.inferred
    );
}

#[test]
fn finish_and_discontinuities_end_episodes() {
    let samples = scene(14_000, &BOUT_A);
    // Pause during bout A.
    let mut h = Harness::new();
    h.feed(&samples[..RATE * 12], &[1600]);
    assert!(h.analyser.open_episode().is_some());
    h.analyser.finish(EndReason::Paused, &mut h.events);
    let ended = h.ended();
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].end_reason, EndReason::Paused);
    assert!(h.analyser.open_episode().is_none());
    // Scores for patches dropped by finish are ignored.
    h.analyser.on_scores(10_000, None, &mut h.events);
    assert_eq!(h.ended().len(), 1);

    // A discontinuity with a 30 s jump in the middle of bout A: the episode ends with
    // StreamLost, and the second half (3 bursts) opens a new one.
    let mut h = Harness::new();
    h.feed(&samples[..RATE * 23 / 2], &[1600]);
    assert!(h.analyser.open_episode().is_some());
    let resume_ms = T0 + 41_500;
    h.feed_after_discontinuity(resume_ms, &samples[RATE * 23 / 2..]);
    h.feed(&scene(8_000, &[]), &[1600]);
    let ended = h.ended();
    assert_eq!(ended.len(), 2, "{:?}", h.events);
    assert_eq!(ended[0].end_reason, EndReason::StreamLost);
    assert!(ended[0].end_ms < T0 + 12_000);
    assert_eq!(ended[1].end_reason, EndReason::Quiet);
    assert!(ended[1].start_ms >= resume_ms);
    assert!(ended[1].bark_count >= 2 && ended[1].bark_count <= 3);
}

#[test]
fn patch_times_follow_a_skewed_camera_clock() {
    // 62 s with a bout at 50 s; the chunk stamps run 2 % fast or slow (1.2 s by the end).
    let bursts: Vec<usize> = BOUT_A.iter().map(|b| b + 40_000).collect();
    let samples = scene(62_000, &bursts);
    for skew_ppm in [20_000, -20_000] {
        let mut h = Harness::new();
        h.skew_ppm = skew_ppm;
        h.feed(&samples, &[1600]);
        // Every patch is within the re-anchor tolerance plus a chunk of its stamped time, and
        // patches keep moving forward.
        let mut last = None;
        for &(first_frame, start_ms) in &h.patch_times {
            let want = h.stamp(usize::try_from(first_frame).unwrap() * 160);
            assert!(
                (start_ms - want).abs() <= RESYNC_MS + 100,
                "skew {skew_ppm}: patch at frame {first_frame}: {start_ms} vs {want}"
            );
            if let Some(prev) = last {
                assert!(
                    start_ms - prev >= 240,
                    "skew {skew_ppm}: {prev} -> {start_ms}"
                );
            }
            last = Some(start_ms);
        }
        let ended = h.ended();
        assert_eq!(ended.len(), 1, "skew {skew_ppm}: {:?}", h.events);
        let a = &ended[0];
        assert_eq!(a.end_reason, EndReason::Quiet);
        assert_eq!(a.bark_count, 6, "skew {skew_ppm}: {a:?}");
        let first = h.stamp(bursts[0] * RATE / 1000);
        let last_end = h.stamp((bursts[5] + 150) * RATE / 1000);
        assert!(
            a.start_ms >= first - 1000 - RESYNC_MS && a.start_ms <= first + RESYNC_MS,
            "skew {skew_ppm}: {a:?} vs first burst {first}"
        );
        assert!(
            a.end_ms >= last_end - RESYNC_MS && a.end_ms <= last_end + 1050 + RESYNC_MS,
            "skew {skew_ppm}: {a:?} vs last burst end {last_end}"
        );
    }
}

#[test]
fn a_stamp_jump_without_a_discontinuity_moves_the_patch_times() {
    // 20 s stamped by the sample count, then the stamps jump 3 s ahead (packets lost upstream
    // that ffmpeg did not fill in), still without a discontinuity.
    let samples = scene(30_000, &[]);
    let split = RATE * 20;
    let mut h = Harness::new();
    h.feed(&samples[..split], &[1600]);
    h.offset_ms = 3000;
    h.feed(&samples[split..], &[1600]);
    let after: Vec<_> = h
        .patch_times
        .iter()
        .filter(|&&(f, _)| usize::try_from(f).unwrap() * 160 >= split)
        .collect();
    assert!(after.len() >= 15, "{} patches after the jump", after.len());
    for &&(first_frame, start_ms) in &after {
        let want = h.stamp(usize::try_from(first_frame).unwrap() * 160);
        assert!(
            (start_ms - want).abs() <= 10,
            "patch at frame {first_frame}: {start_ms} vs {want}"
        );
    }
}

#[test]
fn a_small_step_back_at_a_discontinuity_keeps_the_episode_open() {
    // Bout A, then a dropped chunk whose next stamp is 1.8 s behind the sample count (the
    // analyser had run ahead of the reader's clock): the open episode continues.
    let samples = scene(14_000, &BOUT_A);
    let split = RATE * 23 / 2;
    let mut h = Harness::new();
    h.feed(&samples[..split], &[1600]);
    assert!(h.analyser.open_episode().is_some());
    h.feed_after_discontinuity(T0 + 11_500 - 1800, &samples[split..]);
    h.feed(&scene(8_000, &[]), &[1600]);
    let ended = h.ended();
    assert_eq!(h.started(), 1, "{:?}", h.events);
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].end_reason, EndReason::Quiet);
    assert!(ended[0].bark_count >= 5, "{:?}", ended[0]);
    // Patch times never go back.
    assert!(h.patch_times.windows(2).all(|w| w[1].1 > w[0].1));
}

#[test]
fn set_params_applies_new_thresholds() {
    let mut params = EpisodeParams::default();
    params.thresholds.bark = 0.999_999;
    params.kinds = vec![Kind::Bark];
    let mut h = Harness::with(GateParams::default(), params.clone());
    h.feed(&scene(20_000, &BOUT_A), &[1600]);
    assert_eq!(h.started(), 0);
    params.thresholds.bark = 0.35;
    h.analyser.set_params(GateParams::default(), params);
    h.feed(&scene(20_000, &BOUT_A), &[1600]);
    assert_eq!(h.ended().len(), 1);
}

#[test]
fn marker_fixture_bursts_score_as_barks() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    for name in ["marker_bursts", "marker_bursts_8k"] {
        let entry = &manifest["files"][name];
        let onsets: Vec<i64> = entry["onsetMs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        let bytes = std::fs::read(dir.join(format!("{name}.s16"))).unwrap();
        let samples: Vec<i16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&b| i16::from_le_bytes(b))
            .collect();
        let mut h = Harness::new();
        let mut ready = Vec::new();
        h.analyser
            .push_chunk(T0, &samples, true, &mut ready, &mut h.events);
        assert_eq!(ready.len() as u64, entry["patches"].as_u64().unwrap());
        for p in &ready {
            let start = p.start_ms - T0;
            // Bursts are 150 ms; a patch spans 975 ms.
            let covers = onsets.iter().any(|&o| o >= start && o + 150 <= start + 975);
            let score = h.tagger.score(&p.patch);
            if covers {
                assert!(score > 0.9, "{name} patch at {start} ms: {score}");
            }
        }
    }
}

/// A 16 kHz mono 16-bit WAV.
fn write_wav(path: &Path, samples: &[i16]) {
    let data_len = u32::try_from(samples.len() * 2).unwrap();
    let mut bytes = Vec::with_capacity(44 + samples.len() * 2);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes()); // PCM
    bytes.extend_from_slice(&1u16.to_le_bytes()); // mono
    bytes.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    bytes.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn bark_replay_cli_finds_the_bout_episodes() {
    let ffmpeg = std::env::var("DD_FFMPEG").unwrap_or_else(|_| "ffmpeg".to_owned());
    if std::process::Command::new(&ffmpeg)
        .arg("-version")
        .output()
        .is_err()
    {
        eprintln!("skipping bark-replay: no ffmpeg ({ffmpeg})");
        return;
    }
    // The bark scene split into two contiguous segments (as recordings are), the split inside
    // the quiet between the bouts.
    let samples = bout_scene();
    let dir = tempfile::tempdir().unwrap();
    let split = RATE * 20;
    write_wav(&dir.path().join("seg-1.wav"), &samples[..split]);
    write_wav(&dir.path().join("seg-2.wav"), &samples[split..]);
    let list = serde_json::json!([
        {"file": "seg-2.wav", "startMs": T0 + 20_000},
        {"file": "seg-1.wav", "startMs": T0},
    ]);
    let list_path = dir.path().join("list.json");
    std::fs::write(&list_path, list.to_string()).unwrap();

    let out = std::process::Command::new(env!("CARGO_BIN_EXE_bark-replay"))
        .args([
            "--tone",
            "1000",
            "--windows",
            "--ffmpeg",
            &ffmpeg,
            "--input",
        ])
        .arg(&list_path)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let lines: Vec<serde_json::Value> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines[0]["type"], "tagger");
    assert_eq!(lines[0]["name"], "tone");
    let episodes: Vec<&serde_json::Value> =
        lines.iter().filter(|l| l["type"] == "episode").collect();
    let windows = lines.iter().filter(|l| l["type"] == "window").count();
    assert_eq!(episodes.len(), 2, "{episodes:?}");
    assert_eq!(episodes[0]["barkCount"], 6);
    assert_eq!(episodes[1]["barkCount"], 3);
    assert_eq!(episodes[0]["tagger"], "tone");
    assert_eq!(episodes[1]["endReason"], "quiet");
    // Same result as the in-process analyser.
    let mut h = Harness::new();
    h.feed(&samples, &[1600]);
    for (cli, lib) in episodes.iter().zip(h.ended()) {
        assert_eq!(cli["startMs"], lib.start_ms);
        assert_eq!(cli["endMs"], lib.end_ms);
    }
    assert_eq!(windows, h.patches);
}
