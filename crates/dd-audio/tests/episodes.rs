//! Episode builder rules (design 3): opening, closing, merging, gaps, max duration, finish,
//! bark count, summary statistics and score pooling.

use dd_audio::episode::{
    EndReason, EpisodeBuilder, EpisodeEvent, EpisodeParams, EpisodeSummary, HOP_MS, MAX_SCORES,
    WindowResult,
};
use dd_audio::model::{Kind, KindScores};

const T0: i64 = 1_700_000_000_000;
const HOP: i64 = HOP_MS as i64;
const CENTRE: i64 = 487;

fn bark(score: f32) -> KindScores {
    KindScores {
        bark: score,
        ..KindScores::default()
    }
}

/// Window `k` of a regular 480 ms grid.
fn win(k: i64, scores: KindScores) -> WindowResult {
    WindowResult {
        start_ms: T0 + k * HOP,
        scores,
        gated: false,
        onsets: 0,
        peak_db: -30.0,
    }
}

fn pos(k: i64) -> WindowResult {
    win(k, bark(0.9))
}

fn neg(k: i64) -> WindowResult {
    win(k, bark(0.05))
}

fn centre(k: i64) -> i64 {
    T0 + k * HOP + CENTRE
}

struct Run {
    builder: EpisodeBuilder,
    events: Vec<EpisodeEvent>,
}

impl Run {
    fn new(params: EpisodeParams) -> Self {
        Self {
            builder: EpisodeBuilder::new("fake-1", params),
            events: Vec::new(),
        }
    }

    fn push(&mut self, w: &WindowResult) -> &mut Self {
        self.builder.push(w, &mut self.events);
        self
    }

    fn feed(&mut self, ws: impl IntoIterator<Item = WindowResult>) -> &mut Self {
        for w in ws {
            self.push(&w);
        }
        self
    }

    fn started(&self) -> usize {
        self.events
            .iter()
            .filter(|e| matches!(e, EpisodeEvent::Started { .. }))
            .count()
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
}

fn negatives(from: i64, n: i64) -> impl Iterator<Item = WindowResult> {
    (from..from + n).map(neg)
}

#[test]
fn opens_on_three_of_five_and_starts_at_the_first_positive() {
    let mut run = Run::new(EpisodeParams::default());
    run.feed([neg(0), pos(1), neg(2), pos(3)]);
    assert_eq!(run.started(), 0);
    assert!(run.builder.open_id().is_none());
    run.push(&pos(4));
    assert_eq!(run.started(), 1);
    let EpisodeEvent::Started {
        id,
        camera_id,
        start_ms,
        kind,
        continuation_of,
    } = &run.events[0]
    else {
        panic!("expected Started, got {:?}", run.events[0]);
    };
    assert_eq!(run.builder.open_id(), Some(*id));
    assert_eq!(id.get_version_num(), 7);
    assert_eq!(camera_id, "fake-1");
    assert_eq!(*start_ms, centre(1) - 240);
    assert_eq!(*kind, Kind::Bark);
    assert_eq!(*continuation_of, None);
}

#[test]
fn two_of_five_or_spread_out_positives_do_not_open() {
    let mut run = Run::new(EpisodeParams::default());
    // P N N N P P: the first P has left the 5-window set when the third arrives.
    run.feed([pos(0), neg(1), neg(2), neg(3), pos(4), pos(5)]);
    assert_eq!(run.started(), 0);
    run.push(&pos(6));
    assert_eq!(run.started(), 1);
}

#[test]
fn closes_after_quiet_and_ends_at_merge_gap() {
    let mut run = Run::new(EpisodeParams::default());
    run.feed((0..6).map(pos));
    assert_eq!(run.started(), 1);
    // Last positive is window 5. close_quiet 4000 ms -> closing at window 5 + 9 (4320 ms).
    run.feed(negatives(6, 8));
    assert!(!run.builder.is_closing());
    run.push(&neg(14));
    assert!(run.builder.is_closing());
    assert_eq!(run.ended(), []);
    // merge_gap 5000 ms -> ended at window 5 + 11 (5280 ms).
    run.push(&neg(15));
    assert_eq!(run.ended(), []);
    run.push(&neg(16));
    let ended = run.ended();
    assert_eq!(ended.len(), 1);
    let s = &ended[0];
    assert_eq!(s.end_reason, EndReason::Quiet);
    assert_eq!(s.start_ms, centre(0) - 240);
    assert_eq!(s.end_ms, centre(5) + 240);
    assert_eq!(s.windows, 6);
    assert_eq!(s.positive_windows, 6);
    assert!(run.builder.open_id().is_none());
    // A fresh set of positives opens a new episode.
    run.feed((17..20).map(pos));
    assert_eq!(run.started(), 2);
}

#[test]
fn positives_within_the_merge_gap_continue_the_episode() {
    let mut run = Run::new(EpisodeParams::default());
    run.feed((0..4).map(pos));
    // 9 negatives: 4.32 s after the last positive (closing), then a positive at 4.8 s.
    run.feed(negatives(4, 9));
    assert!(run.builder.is_closing());
    run.push(&pos(13));
    assert!(!run.builder.is_closing());
    run.feed(negatives(14, 11));
    let ended = run.ended();
    assert_eq!(run.started(), 1);
    assert_eq!(ended.len(), 1);
    let s = &ended[0];
    assert_eq!(s.end_ms, centre(13) + 240);
    // Windows 0..=13, of which 5 positive.
    assert_eq!(s.windows, 14);
    assert_eq!(s.positive_windows, 5);
}

#[test]
fn gated_windows_and_disabled_kinds_are_never_positive() {
    let mut run = Run::new(EpisodeParams::default());
    for k in 0..5 {
        let mut w = pos(k);
        w.gated = true;
        run.push(&w);
    }
    assert_eq!(run.started(), 0);

    let params = EpisodeParams {
        kinds: vec![Kind::Howl],
        ..EpisodeParams::default()
    };
    let mut run = Run::new(params);
    run.feed((0..5).map(pos));
    assert_eq!(run.started(), 0, "bark is disabled");
    let howl = KindScores {
        howl: 0.31,
        ..KindScores::default()
    };
    run.feed((5..8).map(|k| win(k, howl)));
    assert_eq!(run.started(), 1);
    assert!(matches!(
        run.events[0],
        EpisodeEvent::Started {
            kind: Kind::Howl,
            ..
        }
    ));
}

#[test]
fn thresholds_are_per_kind() {
    let mut params = EpisodeParams::default();
    params.thresholds.bark = 0.5;
    assert!(!params.is_positive(&bark(0.49)));
    assert!(params.is_positive(&bark(0.5)));
    let whine = KindScores {
        whine: 0.3,
        ..KindScores::default()
    };
    assert!(params.is_positive(&whine));
    params.thresholds.set(Kind::Whine, 0.31);
    assert!(!params.is_positive(&whine));
    // dog alone never makes a window positive.
    let dog = KindScores {
        dog: 1.0,
        ..KindScores::default()
    };
    assert!(!params.is_positive(&dog));
}

#[test]
fn a_short_window_gap_counts_as_negatives() {
    // P P <3 s gap> P: the gap stands for ~5 negative windows, so the set is not 3 of 5.
    let mut run = Run::new(EpisodeParams::default());
    run.feed([pos(0), pos(1)]);
    let mut late = pos(0);
    late.start_ms = T0 + HOP + 3000;
    run.push(&late);
    assert_eq!(run.started(), 0);

    // Without the gap the same three positives open.
    let mut run = Run::new(EpisodeParams::default());
    run.feed([pos(0), pos(1), pos(2)]);
    assert_eq!(run.started(), 1);

    // A 2.5 s gap inside an open episode leaves the episode open and the score grid has zeros.
    let mut run = Run::new(EpisodeParams::default());
    run.feed((0..4).map(pos));
    run.feed((10..12).map(pos)); // windows 4..=9 missing: 2.88 s
    run.feed(negatives(12, 12));
    let ended = run.ended();
    assert_eq!(ended.len(), 1);
    let s = &ended[0];
    assert_eq!(s.end_reason, EndReason::Quiet);
    assert_eq!(s.end_ms, centre(11) + 240);
    assert_eq!(s.windows, 6);
    assert_eq!(s.scores.bark.len(), 12);
    assert_eq!(s.scores.bark[5], 0);
    assert_eq!(s.scores.bark[10], 230); // round(0.9 * 255)
}

#[test]
fn a_gap_that_outlasts_the_quiet_time_ends_the_episode_before_the_next_bout() {
    // P P P opens (last positive L = centre(2)); negatives to L + 4320 make it closing.
    let mut run = Run::new(EpisodeParams::default());
    run.feed((0..3).map(pos));
    run.feed(negatives(3, 9));
    assert!(run.builder.is_closing());
    // A 2.5 s window gap, then a positive at L + 6820 (> merge_gap 5000): the missing windows
    // are negatives, so the first bout ended Quiet during the gap.
    let mut late = pos(0);
    late.start_ms = centre(2) + 6820 - CENTRE;
    run.push(&late);
    let ended = run.ended();
    assert_eq!(ended.len(), 1, "{:?}", run.events);
    assert_eq!(ended[0].end_reason, EndReason::Quiet);
    assert_eq!(ended[0].end_ms, centre(2) + 240);
    assert!(run.builder.open_id().is_none());
    // The late positive starts fresh idle history: two more open a second episode there.
    for k in 1..3 {
        let mut w = late;
        w.start_ms += k * HOP;
        run.push(&w);
    }
    assert_eq!(run.started(), 2);
    let EpisodeEvent::Started { start_ms, .. } = run.events.last().unwrap() else {
        panic!("expected Started, got {:?}", run.events);
    };
    assert_eq!(*start_ms, late.centre_ms() - 240);
}

#[test]
fn a_long_gap_or_time_going_back_ends_with_stream_lost() {
    let mut run = Run::new(EpisodeParams::default());
    run.feed((0..5).map(pos));
    // Next window 5.28 s later (>= merge_gap).
    run.push(&pos(16));
    let ended = run.ended();
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].end_reason, EndReason::StreamLost);
    assert_eq!(ended[0].end_ms, centre(4) + 240);
    // The late window starts from Idle.
    assert!(run.builder.open_id().is_none());

    let mut run = Run::new(EpisodeParams::default());
    run.feed((10..15).map(pos));
    run.push(&pos(3));
    assert_eq!(run.ended()[0].end_reason, EndReason::StreamLost);
}

#[test]
fn max_duration_splits_into_a_continuation() {
    let params = EpisodeParams {
        max_episode_ms: 10_000,
        ..EpisodeParams::default()
    };
    let mut run = Run::new(params);
    run.feed((0..30).map(pos));
    let ended = run.ended();
    assert_eq!(ended.len(), 1);
    let first = &ended[0];
    assert_eq!(first.end_reason, EndReason::MaxDuration);
    assert!(first.end_ms - first.start_ms <= 10_000);
    let starts: Vec<_> = run
        .events
        .iter()
        .filter_map(|e| match e {
            EpisodeEvent::Started {
                id,
                start_ms,
                continuation_of,
                ..
            } => Some((*id, *start_ms, *continuation_of)),
            EpisodeEvent::Ended(_) => None,
        })
        .collect();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[0].0, first.id);
    assert_eq!(starts[1].2, Some(first.id));
    assert_eq!(
        starts[1].1, first.end_ms,
        "the continuation starts where the first ended"
    );
    // Ended(MaxDuration) comes before the continuation's Started.
    let ended_at = run
        .events
        .iter()
        .position(|e| matches!(e, EpisodeEvent::Ended(_)))
        .unwrap();
    assert!(matches!(
        run.events[ended_at + 1],
        EpisodeEvent::Started {
            continuation_of: Some(_),
            ..
        }
    ));
    run.builder.finish(EndReason::Shutdown, &mut run.events);
    let ended = run.ended();
    assert_eq!(ended[1].continuation_of, Some(first.id));
    assert_eq!(ended[1].end_reason, EndReason::Shutdown);
}

#[test]
fn finish_ends_the_open_episode_with_the_reason() {
    for reason in [
        EndReason::Paused,
        EndReason::StreamLost,
        EndReason::Disabled,
        EndReason::Shutdown,
    ] {
        let mut run = Run::new(EpisodeParams::default());
        run.feed((0..4).map(pos));
        run.feed(negatives(4, 2));
        run.builder.finish(reason, &mut run.events);
        let ended = run.ended();
        assert_eq!(ended.len(), 1);
        assert_eq!(ended[0].end_reason, reason);
        assert_eq!(
            ended[0].end_ms,
            centre(3) + 240,
            "trailing negatives are cut"
        );
        assert!(run.builder.open_id().is_none());
    }
    // Idle: nothing to end; a partial opening set is forgotten.
    let mut run = Run::new(EpisodeParams::default());
    run.feed([pos(0), pos(1)]);
    run.builder.finish(EndReason::Paused, &mut run.events);
    assert_eq!(run.events, []);
    run.push(&pos(2));
    assert_eq!(run.started(), 0);
}

#[test]
fn bark_count_sums_onsets_of_positive_windows_only() {
    let mut run = Run::new(EpisodeParams::default());
    let mut ws: Vec<WindowResult> = (0..6).map(pos).collect();
    for (w, n) in ws.iter_mut().zip([1, 2, 0, 1, 1, 3]) {
        w.onsets = n;
    }
    ws[2] = neg(2);
    ws[2].onsets = 5; // a negative window: its onsets do not count
    let mut before = neg(-1);
    before.onsets = 4; // before the episode
    run.push(&before);
    run.feed(ws);
    run.builder.finish(EndReason::Shutdown, &mut run.events);
    let s = &run.ended()[0];
    assert_eq!(s.bark_count, 1 + 2 + 1 + 1 + 3);
    assert_eq!(s.windows, 6);
    assert_eq!(s.positive_windows, 5);
}

#[test]
fn summary_statistics() {
    let mut run = Run::new(EpisodeParams::default());
    let scores = [0.5, 0.9, 0.2, 0.7, 0.6];
    let mut ws: Vec<WindowResult> = scores
        .iter()
        .zip(0..)
        .map(|(&s, k)| {
            let mut w = win(k, bark(s));
            w.peak_db = -40.0 + k as f32;
            w
        })
        .collect();
    // Howl is strong but in one window only; bark wins on the sum.
    ws[3].scores.howl = 0.95;
    ws[3].scores.dog = 0.4;
    run.feed(ws);
    run.builder.finish(EndReason::Shutdown, &mut run.events);
    let s = &run.ended()[0];
    assert_eq!(s.kind, Kind::Bark);
    assert_eq!(s.camera_id, "fake-1");
    assert!((s.peak_score - 0.9).abs() < 1e-6);
    assert_eq!(s.peak_ms, centre(1));
    // Positive windows (>= 0.35 bark or >= 0.30 howl): 0, 1, 3, 4.
    assert_eq!(s.positive_windows, 4);
    assert_eq!(s.windows, 5);
    let mean = (0.5 + 0.9 + 0.7 + 0.6) / 4.0;
    assert!((s.mean_score - mean).abs() < 1e-6);
    let confidence = (0.9 + 0.7 + 0.6) / 3.0;
    assert!((s.confidence - confidence).abs() < 1e-6);
    assert!((s.peaks.bark - 0.9).abs() < 1e-6);
    assert!((s.peaks.howl - 0.95).abs() < 1e-6);
    assert!((s.peaks.dog - 0.4).abs() < 1e-6);
    assert!((s.peak_dbfs - -36.0).abs() < 1e-6);
    // Clip: peak ± 4 s clamped to [start - 2 s, end + 2 s].
    assert_eq!(s.clip_start_ms, s.start_ms - 2000);
    assert_eq!(s.clip_end_ms, s.end_ms + 2000);
    assert!(s.clip_end_ms < s.peak_ms + 4000);
    // Scores grid.
    assert_eq!(s.scores.hop_ms, HOP_MS);
    assert_eq!(s.scores.first_ms, s.start_ms);
    assert_eq!(s.scores.bark, vec![128, 230, 51, 179, 153]);
    assert_eq!(s.scores.howl, vec![0, 0, 0, 242, 0]);
    assert_eq!(s.scores.whine.len(), 5);
    assert_eq!(s.scores.growl.len(), 5);
    // Serialises with the protocol's field names.
    let json = serde_json::to_value(s).unwrap();
    assert_eq!(json["endReason"], "shutdown");
    assert_eq!(json["kind"], "bark");
    assert!(json["scores"]["hopMs"].is_number());
    assert!(json["clipStartMs"].is_number());
}

#[test]
fn howl_wins_when_its_sum_is_larger() {
    let mut run = Run::new(EpisodeParams::default());
    let both = KindScores {
        bark: 0.4,
        howl: 0.8,
        ..KindScores::default()
    };
    run.feed((0..5).map(|k| win(k, both)));
    run.builder.finish(EndReason::Quiet, &mut run.events);
    let s = &run.ended()[0];
    assert_eq!(s.kind, Kind::Howl);
    assert!((s.peak_score - 0.8).abs() < 1e-6);
}

#[test]
fn long_episodes_pool_the_score_grid() {
    let mut run = Run::new(EpisodeParams::default());
    let n = i64::try_from(MAX_SCORES).unwrap() + 101; // 1301 windows -> 651 after one pooling
    run.feed((0..n).map(|k| win(k, bark(if k % 2 == 0 { 0.4 } else { 0.8 }))));
    run.builder.finish(EndReason::Shutdown, &mut run.events);
    let s = &run.ended()[0];
    assert_eq!(s.windows, u32::try_from(n).unwrap());
    assert_eq!(s.scores.hop_ms, 2 * HOP_MS);
    assert_eq!(s.scores.bark.len(), 651);
    assert!(s.scores.bark.len() <= MAX_SCORES);
    // Pairs (0.4, 0.8) pool to 0.8; the odd last one stays 0.4.
    assert_eq!(s.scores.bark[0], 204);
    assert_eq!(s.scores.bark[650], 102);
    assert_eq!(s.scores.howl.len(), 651);
}

#[test]
fn set_params_applies_to_new_windows() {
    let mut run = Run::new(EpisodeParams::default());
    run.feed([win(0, bark(0.3)), win(1, bark(0.3))]);
    let mut params = EpisodeParams::default();
    params.thresholds.bark = 0.25;
    run.builder.set_params(params.clone());
    assert_eq!(run.builder.params(), &params);
    run.push(&win(2, bark(0.3)));
    // The first two were judged under the old threshold (negative).
    assert_eq!(run.started(), 0);
    run.feed([win(3, bark(0.3)), win(4, bark(0.3))]);
    assert_eq!(run.started(), 1);
}
