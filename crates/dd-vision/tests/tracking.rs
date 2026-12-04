//! Tracking scenarios from the phase 2 test plan: the per-camera tracker driven with
//! synthetic detections (no model needed) at the idle 5 fps unless stated otherwise. The
//! phase 2b ones feed main-stream tile and crop views too.

use std::collections::HashMap;

use dd_vision::track::{
    BBox, CameraTracker, ClassFilter, EndReason, FilterSettings, LifecycleConfig, Observation,
    Point, Pose, Sample, SourceHits, TrackEvent, TrackState, TrackStats, TrackerConfig, View, Zone,
    ZoneKind,
};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Dog,
    Cat,
    Person,
}

/// 2025-12-04 00:00:00 UTC.
const T0: i64 = 1_764_806_400_000;
/// 5 fps.
const FRAME_MS: i64 = 200;

fn observation(class: Class, x: f64, y: f64, score: f64) -> Observation<Class> {
    Observation {
        class,
        bbox: BBox::new(x, y, 0.12, 0.2),
        score,
    }
}

fn dog(x: f64, y: f64) -> Observation<Class> {
    observation(Class::Dog, x, y, 0.9)
}

/// A distant dog, 0.1 of the frame high: under what the substream detector finds.
fn small_dog(x: f64, y: f64) -> Observation<Class> {
    Observation {
        class: Class::Dog,
        bbox: BBox::new(x, y, 0.06, 0.1),
        score: 0.9,
    }
}

/// x of a dog walking right from 0.1 at 0.15 of the frame width per second (5 fps).
fn walk_x(frame: i32) -> f64 {
    0.1 + 0.03 * f64::from(frame)
}

/// A camera under test: the tracker, the frame clock and every event so far.
struct Cam {
    tracker: CameraTracker<Class>,
    now: i64,
    events: Vec<TrackEvent<Class>>,
}

impl Cam {
    fn new() -> Self {
        Self::with(&TrackerConfig::default(), Pose::default())
    }

    /// A camera whose tracker groups dog and cat, as the daemon's does.
    fn grouped() -> Self {
        let mut cam = Self::new();
        cam.tracker = cam
            .tracker
            .with_association_group(&[Class::Dog, Class::Cat]);
        cam
    }

    /// The final class of every ended track.
    fn ended_classes(&self) -> Vec<Class> {
        self.events
            .iter()
            .filter_map(|e| match e {
                TrackEvent::Ended { class, .. } => Some(*class),
                _ => None,
            })
            .collect()
    }

    fn with(config: &TrackerConfig, pose: Pose) -> Self {
        Self {
            tracker: CameraTracker::new(*config, FilterSettings::default(), pose),
            now: T0,
            events: Vec::new(),
        }
    }

    /// One frame at the current time; the clock then moves on by `FRAME_MS`.
    fn frame(&mut self, dets: &[Observation<Class>]) -> Vec<TrackEvent<Class>> {
        let events = self.tracker.update(self.now, dets);
        self.now += FRAME_MS;
        self.record(events)
    }

    /// `n` frames without detections.
    fn empty(&mut self, n: usize) -> Vec<TrackEvent<Class>> {
        (0..n).flat_map(|_| self.frame(&[])).collect()
    }

    /// One frame that saw `view` at the current time; the clock then moves on by `FRAME_MS`.
    fn view(&mut self, dets: &[Observation<Class>], view: View) -> Vec<TrackEvent<Class>> {
        let events = self.tracker.update_view(self.now, dets, view);
        self.now += FRAME_MS;
        self.record(events)
    }

    /// `n` frames of `view` without detections.
    fn empty_view(&mut self, n: usize, view: View) -> Vec<TrackEvent<Class>> {
        (0..n).flat_map(|_| self.view(&[], view)).collect()
    }

    /// The state of the live track whose last box starts at `x`.
    fn state_at(&self, x: f64) -> Option<TrackState> {
        self.tracker
            .tracks()
            .find(|t| (t.bbox.x - x).abs() < 1e-9)
            .map(|t| t.state)
    }

    /// The statistics of every ended track.
    fn stats(&self) -> Vec<TrackStats> {
        self.events
            .iter()
            .filter_map(|e| match e {
                TrackEvent::Ended { stats, .. } => Some(*stats),
                _ => None,
            })
            .collect()
    }

    /// Keep events that come from calls other than `frame`.
    fn record(&mut self, events: Vec<TrackEvent<Class>>) -> Vec<TrackEvent<Class>> {
        self.events.extend(events.iter().cloned());
        events
    }

    fn started(&self) -> Vec<(Uuid, Class, i64)> {
        started(&self.events)
    }

    fn ended(&self) -> Vec<(Uuid, EndReason, i64)> {
        ended(&self.events)
    }

    /// Every sample of a track, the first one (from `Started`) included.
    fn samples(&self, id: Uuid) -> Vec<Sample> {
        self.events
            .iter()
            .filter(|e| e.track_id() == id)
            .filter_map(|e| match e {
                TrackEvent::Started { first, .. } => Some(*first),
                TrackEvent::Sample { sample, .. } => Some(*sample),
                _ => None,
            })
            .collect()
    }

    /// (enter?, zone id, time) of a track's zone events.
    fn zone_events(&self, id: Uuid) -> Vec<(bool, i64, i64)> {
        self.events
            .iter()
            .filter(|e| e.track_id() == id)
            .filter_map(|e| match e {
                TrackEvent::ZoneEnter { zone_id, ts_ms, .. } => Some((true, *zone_id, *ts_ms)),
                TrackEvent::ZoneExit { zone_id, ts_ms, .. } => Some((false, *zone_id, *ts_ms)),
                _ => None,
            })
            .collect()
    }
}

fn started(events: &[TrackEvent<Class>]) -> Vec<(Uuid, Class, i64)> {
    events
        .iter()
        .filter_map(|e| match e {
            TrackEvent::Started {
                track_id,
                class,
                start_ms,
                ..
            } => Some((*track_id, *class, *start_ms)),
            _ => None,
        })
        .collect()
}

fn ended(events: &[TrackEvent<Class>]) -> Vec<(Uuid, EndReason, i64)> {
    events
        .iter()
        .filter_map(|e| match e {
            TrackEvent::Ended {
                track_id,
                reason,
                end_ms,
                ..
            } => Some((*track_id, *reason, *end_ms)),
            _ => None,
        })
        .collect()
}

/// What `assert_well_formed` remembers per track.
#[derive(Default)]
struct Seen {
    started: Option<i64>,
    last_ts: i64,
    inside: Vec<i64>,
    ended: bool,
    class: Option<Class>,
}

/// The protocol relies on this: per track, `Started` first, samples in time order, zone
/// enters and exits alternating, every zone left before `Ended`, nothing after `Ended`,
/// the moving and stationary time adding up to the duration, and `Ended` carrying the
/// class of `Started` or of the latest `ClassChanged` (which must change it).
fn assert_well_formed(events: &[TrackEvent<Class>]) {
    let mut seen: HashMap<Uuid, Seen> = HashMap::new();
    for event in events {
        let track = seen.entry(event.track_id()).or_default();
        assert!(!track.ended, "event after Ended: {event:?}");
        if let TrackEvent::Started {
            start_ms,
            first,
            class,
            ..
        } = event
        {
            assert_eq!(track.started, None, "started twice: {event:?}");
            track.class = Some(*class);
            assert_eq!(first.ts_ms, *start_ms);
            track.started = Some(*start_ms);
            track.last_ts = *start_ms;
            continue;
        }
        let start_ms = track.started.expect("event before Started");
        match event {
            TrackEvent::Sample { sample, .. } => {
                assert!(
                    sample.ts_ms > track.last_ts,
                    "sample out of order: {event:?}"
                );
                track.last_ts = sample.ts_ms;
            }
            TrackEvent::ZoneEnter { zone_id, ts_ms, .. } => {
                assert!(!track.inside.contains(zone_id), "entered twice: {event:?}");
                assert!(*ts_ms >= start_ms);
                track.inside.push(*zone_id);
            }
            TrackEvent::ZoneExit { zone_id, .. } => {
                assert!(
                    track.inside.contains(zone_id),
                    "left without entering: {event:?}"
                );
                track.inside.retain(|z| z != zone_id);
            }
            TrackEvent::ClassChanged { class, .. } => {
                assert_ne!(track.class, Some(*class), "class unchanged: {event:?}");
                track.class = Some(*class);
            }
            TrackEvent::Ended {
                end_ms,
                stats,
                class,
                ..
            } => {
                assert_eq!(track.class, Some(*class), "ended with another class");
                assert_eq!(track.inside, Vec::<i64>::new(), "ended inside a zone");
                assert!(*end_ms >= track.last_ts);
                assert_eq!(stats.moving_ms + stats.stationary_ms, end_ms - start_ms);
                let by_source = stats.hits_by_source;
                assert_eq!(stats.hits, by_source.sub + by_source.tile + by_source.crop);
                track.ended = true;
            }
            TrackEvent::Started { .. } => unreachable!(),
        }
    }
}

#[test]
fn walking_dog_is_confirmed_on_the_third_detection_and_sampled_at_1_hz() {
    let mut cam = Cam::new();
    assert_eq!(cam.frame(&[dog(walk_x(0), 0.4)]), []);
    assert_eq!(cam.frame(&[dog(walk_x(1), 0.4)]), []);
    let events = cam.frame(&[dog(walk_x(2), 0.4)]);
    let [(id, class, start_ms)] = started(&events)[..] else {
        panic!("expected one start: {events:?}");
    };
    assert_eq!((class, start_ms), (Class::Dog, T0));
    assert!(cam.tracker.has_confirmed(Class::Dog));
    assert!(!cam.tracker.has_confirmed(Class::Cat));
    for frame in 3..28 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    // The first second belongs to the first sample; then one per second.
    let times: Vec<i64> = cam.samples(id).iter().map(|s| s.ts_ms - T0).collect();
    assert_eq!(times, [0, 1_000, 2_000, 3_000, 4_000]);
    assert!(cam.samples(id).iter().all(|s| !s.stationary));
    assert_eq!(cam.ended(), []);
    assert_well_formed(&cam.events);
}

#[test]
fn moving_dog_is_lost_3_s_after_it_was_last_seen() {
    let mut cam = Cam::new();
    for frame in 0..15 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    let last_seen = cam.now - FRAME_MS;
    // Still there (lost) for up to 3 s.
    let quiet = cam.empty(15);
    assert_eq!(ended(&quiet), []);
    assert_eq!(
        cam.tracker.tracks().next().map(|t| t.state),
        Some(TrackState::Lost)
    );
    let events = cam.empty(1);
    let [(_, reason, end_ms)] = ended(&events)[..] else {
        panic!("expected one end: {events:?}");
    };
    assert_eq!((reason, end_ms), (EndReason::Lost, last_seen));
    assert_eq!(cam.now - FRAME_MS - last_seen, 3_200);
    // The pending sample of the last second goes out before the end.
    assert!(matches!(events[0], TrackEvent::Sample { .. }));
    let TrackEvent::Ended { stats, best, .. } = events[events.len() - 1] else {
        panic!("Ended last: {events:?}");
    };
    // First (0 s), the best of second 1 (sent at 2 s) and of second 2 (flushed at the end).
    assert_eq!((stats.hits, stats.samples), (15, 3));
    assert!((stats.max_score - 0.9).abs() < 1e-9 && (stats.median_score - 0.9).abs() < 1e-9);
    assert_eq!(best.ts_ms, T0);
    assert!(!cam.tracker.has_confirmed(Class::Dog));
    assert_well_formed(&cam.events);
}

#[test]
fn one_second_occlusion_keeps_the_id() {
    let mut cam = Cam::new();
    for frame in 0..13 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    // Behind a bush for five frames, then out again further along the same path.
    cam.empty(5);
    for frame in 18..26 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    assert_eq!(cam.started().len(), 1);
    assert_eq!(cam.ended(), []);
    let id = cam.started()[0].0;
    let after = cam
        .samples(id)
        .iter()
        .filter(|s| s.ts_ms >= T0 + 18 * FRAME_MS)
        .count();
    assert!(
        after >= 2,
        "samples after the occlusion: {:?}",
        cam.samples(id)
    );
    assert_well_formed(&cam.events);
}

#[test]
fn changing_frame_rate_keeps_one_track() {
    let mut cam = Cam::new();
    let mut x = 0.05;
    // 5 fps, then 10 fps (a dog track is active), then 2 fps, at the same walking speed.
    for (frames, step_ms) in [(10, 200), (20, 100), (6, 500)] {
        for _ in 0..frames {
            let events = cam.tracker.update(cam.now, &[dog(x, 0.4)]);
            cam.record(events);
            cam.now += step_ms;
            x += 0.1 * step_ms as f64 / 1_000.0;
        }
    }
    assert_eq!(cam.started().len(), 1);
    assert_eq!(cam.ended(), []);
    assert_well_formed(&cam.events);
}

#[test]
fn two_crossing_dogs_keep_their_ids() {
    let mut cam = Cam::new();
    for frame in 0..25 {
        let a = dog(walk_x(frame), 0.40);
        let b = dog(0.78 - 0.03 * f64::from(frame), 0.46);
        // B passes behind A while they cross.
        if (11..=12).contains(&frame) {
            cam.frame(&[a]);
        } else {
            cam.frame(&[a, b]);
        }
    }
    let starts = cam.started();
    assert_eq!(starts.len(), 2, "{starts:?}");
    assert_eq!(cam.ended(), []);
    for (id, _, _) in starts {
        let xs: Vec<f64> = cam.samples(id).iter().map(|s| s.bbox.x).collect();
        let rightwards = xs[0] < 0.5;
        assert!(
            xs.windows(2).all(|w| (w[1] > w[0]) == rightwards),
            "track {id} swapped: {xs:?}"
        );
    }
    let mut finals: Vec<f64> = cam.tracker.tracks().map(|t| t.bbox.x).collect();
    finals.sort_by(f64::total_cmp);
    assert!((finals[0] - 0.06).abs() < 1e-9 && (finals[1] - walk_x(24)).abs() < 1e-9);
    assert_well_formed(&cam.events);
}

#[test]
fn stationary_dog_survives_30_s_without_detections() {
    let mut cam = Cam::new();
    for frame in 0..10 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    // Lies down at x 0.4 for 30 s; the detector jitters a little. Stationary after 10 s.
    for i in 0_u32..150 {
        let jitter = if i.is_multiple_of(2) { 0.002 } else { -0.002 };
        cam.frame(&[dog(0.4 + jitter, 0.4)]);
    }
    let resting = cam.tracker.tracks().next().expect("track");
    assert!(resting.stationary);
    // Then 30 s without a single detection: no end.
    assert_eq!(ended(&cam.empty(150)), []);
    let lost = cam.tracker.tracks().next().expect("track");
    assert_eq!((lost.state, lost.stationary), (TrackState::Lost, true));
    // Seen again in the same spot: the same track carries on.
    for _ in 0..10 {
        cam.frame(&[dog(0.401, 0.4)]);
    }
    let [(id, _, _)] = cam.started()[..] else {
        panic!("one track: {:?}", cam.started());
    };
    assert_eq!(cam.ended(), []);
    let back = cam.tracker.tracks().next().expect("track");
    assert_eq!(
        (back.id, back.state, back.stationary),
        (id, TrackState::Confirmed, true)
    );
    // A resting dog that is gone for good ends 60 s after it was last seen.
    let last_seen = cam.now - FRAME_MS;
    assert_eq!(ended(&cam.empty(300)), []);
    let events = cam.empty(2);
    assert_eq!(ended(&events), [(id, EndReason::Lost, last_seen)]);
    let TrackEvent::Ended { stats, .. } = events[events.len() - 1] else {
        panic!("Ended last: {events:?}");
    };
    assert!(
        stats.stationary_ms > 40_000 && stats.moving_ms > 0,
        "{stats:?}"
    );
    // Stationary samples come every 10 s; the last one is from after the dropout.
    let samples = cam.samples(id);
    let stationary: Vec<i64> = samples
        .iter()
        .filter(|s| s.stationary)
        .map(|s| s.ts_ms)
        .collect();
    assert!(stationary.len() >= 3, "{stationary:?}");
    assert!(
        stationary.windows(2).all(|w| w[1] - w[0] >= 10_000),
        "{stationary:?}"
    );
    assert!(
        samples
            .last()
            .is_some_and(|s| s.stationary && s.ts_ms > T0 + 60_000)
    );
    assert_well_formed(&cam.events);
}

#[test]
fn tentative_tracks_are_never_reported() {
    let mut cam = Cam::new();
    // Two good detections are not enough.
    cam.frame(&[dog(0.3, 0.4)]);
    cam.frame(&[dog(0.3, 0.4)]);
    cam.empty(25);
    // A doubtful "dog" for 10 s: its median score stays under the 0.7 threshold.
    for i in 0..50 {
        let score = [0.6, 0.65, 0.95, 0.55][i % 4];
        cam.frame(&[observation(Class::Dog, 0.3, 0.4, score)]);
        assert!(cam.tracker.tracks().count() <= 1);
    }
    // Under min_score nothing even becomes tentative.
    cam.empty(10);
    cam.frame(&[observation(Class::Dog, 0.3, 0.4, 0.45)]);
    assert_eq!(cam.tracker.tracks().count(), 0);
    assert_eq!(cam.events, []);
    assert!(!cam.tracker.has_confirmed(Class::Dog));
}

#[test]
fn brief_class_switch_keeps_the_dog_track() {
    let mut cam = Cam::new();
    for frame in 0..15 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    // The detector calls it a cat for two frames.
    for frame in 15..17 {
        cam.frame(&[observation(Class::Cat, walk_x(frame), 0.4, 0.75)]);
    }
    for frame in 17..30 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    let starts = cam.started();
    assert_eq!(starts.len(), 1, "{starts:?}");
    assert_eq!(starts[0].1, Class::Dog);
    assert_eq!(cam.ended(), []);
    assert_eq!(cam.tracker.tracks().count(), 1, "the cat tentative is gone");
    assert_well_formed(&cam.events);
}

#[test]
fn persistent_class_switch_starts_a_new_track() {
    let mut cam = Cam::new();
    for frame in 0..15 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    let dog_last_seen = cam.now - FRAME_MS;
    for frame in 15..35 {
        cam.frame(&[observation(Class::Cat, walk_x(frame), 0.4, 0.9)]);
    }
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Dog, Class::Cat]);
    let dog_id = cam.started()[0].0;
    assert_eq!(cam.ended(), [(dog_id, EndReason::Lost, dog_last_seen)]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_dog_and_cat_detections_make_one_dog_track() {
    // A small dog the detector calls a cat every third frame (at a lower score).
    let mut cam = Cam::grouped();
    for frame in 0..40 {
        let det = if frame % 3 == 0 {
            observation(Class::Cat, walk_x(frame), 0.4, 0.7)
        } else {
            dog(walk_x(frame), 0.4)
        };
        cam.frame(&[det]);
        assert!(cam.tracker.tracks().count() <= 1, "frame {frame}");
    }
    assert_eq!(
        cam.tracker.tracks().next().map(|t| t.class),
        Some(Class::Dog)
    );
    cam.empty(20);
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Dog]);
    assert_eq!(cam.ended_classes(), [Class::Dog]);
    assert_eq!(cam.stats()[0].hits, 40);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_genuine_cat_stays_a_cat() {
    // A cat, now and then scored as a dog.
    let mut cam = Cam::grouped();
    for frame in 0..30 {
        let det = if frame % 4 == 3 {
            observation(Class::Dog, walk_x(frame), 0.4, 0.6)
        } else {
            observation(Class::Cat, walk_x(frame), 0.4, 0.9)
        };
        cam.frame(&[det]);
    }
    cam.empty(20);
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Cat]);
    assert_eq!(cam.ended_classes(), [Class::Cat]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_class_follows_the_vote_and_end_reports_the_final_class() {
    // The persistent switch of the ungrouped test above: one track, whose class turns to
    // cat once the cat scores outweigh the dog ones.
    let mut cam = Cam::grouped();
    for frame in 0..15 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    for frame in 15..35 {
        cam.frame(&[observation(Class::Cat, walk_x(frame), 0.4, 0.9)]);
        let class = cam.tracker.tracks().next().map(|t| t.class);
        // 15 dog detections at 0.9 lead until the 16th cat one.
        let expected = if frame < 30 { Class::Dog } else { Class::Cat };
        assert_eq!(class, Some(expected), "frame {frame}");
    }
    let changes: Vec<&TrackEvent<Class>> = cam
        .events
        .iter()
        .filter(|e| matches!(e, TrackEvent::ClassChanged { .. }))
        .collect();
    let id = cam.started()[0].0;
    assert_eq!(
        changes,
        [&TrackEvent::ClassChanged {
            track_id: id,
            class: Class::Cat
        }]
    );
    cam.empty(20);
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Dog]);
    assert_eq!(cam.ended_classes(), [Class::Cat]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_small_dog_main_stream_votes_outweigh_the_substream_cat() {
    // The integration case: the substream (5 fps) sees the 0.1-high dog as a cat and confirms
    // a cat track first; a tile pass (1 fps) then finds the dog. Small substream detections
    // are unreliable, so the first main-stream detection decides the class.
    let mut cam = Cam::grouped();
    let small = |class, x, score| Observation {
        class,
        bbox: BBox::new(x, 0.4, 0.06, 0.1),
        score,
    };
    for frame in 0..40 {
        let x = 0.1 + 0.01 * f64::from(frame);
        if frame % 5 == 4 {
            cam.view(&[small(Class::Dog, x, 0.95)], View::tile());
        } else {
            cam.view(&[small(Class::Cat, x, 0.75)], View::sub());
        }
        assert!(cam.tracker.tracks().count() <= 1, "frame {frame}");
    }
    cam.empty(20);
    let starts = cam.started();
    assert_eq!(starts.len(), 1, "{starts:?}");
    assert_eq!(
        starts[0].1,
        Class::Cat,
        "the substream confirmed it before the tiles"
    );
    assert!(cam.events.contains(&TrackEvent::ClassChanged {
        track_id: starts[0].0,
        class: Class::Dog
    }));
    assert_eq!(cam.ended_classes(), [Class::Dog]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_small_substream_only_track_keeps_its_substream_class() {
    // Without the main-stream pass the small substream detections are all there is.
    let mut cam = Cam::grouped();
    for frame in 0..30 {
        let class = if frame % 4 == 3 {
            Class::Dog
        } else {
            Class::Cat
        };
        cam.view(
            &[Observation {
                class,
                bbox: BBox::new(0.1 + 0.01 * f64::from(frame), 0.4, 0.06, 0.1),
                score: 0.75,
            }],
            View::sub(),
        );
    }
    cam.empty(20);
    assert_eq!(cam.started().len(), 1);
    assert_eq!(cam.ended_classes(), [Class::Cat]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_tracker_keeps_people_apart() {
    let mut cam = Cam::grouped();
    for frame in 0..15 {
        cam.frame(&[dog(walk_x(frame), 0.4)]);
    }
    for frame in 15..35 {
        cam.frame(&[observation(Class::Person, walk_x(frame), 0.4, 0.9)]);
    }
    cam.empty(20);
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Dog, Class::Person]);
    assert_eq!(cam.ended_classes(), [Class::Dog, Class::Person]);
    assert_well_formed(&cam.events);
}

/// The detector boxing one animal at `x` as both a dog and a cat (`IoU` about 0.7).
fn dog_and_cat(x: f64, dog_score: f64, cat_score: f64) -> [Observation<Class>; 2] {
    [
        observation(Class::Dog, x, 0.4, dog_score),
        observation(Class::Cat, x + 0.02, 0.41, cat_score),
    ]
}

#[test]
fn grouped_simultaneous_dog_and_cat_boxes_make_one_track() {
    let mut cam = Cam::grouped();
    for frame in 0..40 {
        cam.frame(&dog_and_cat(walk_x(frame), 0.75, 0.85));
        assert!(cam.tracker.tracks().count() <= 1, "frame {frame}");
    }
    cam.empty(20);
    assert_eq!(cam.started().len(), 1, "{:?}", cam.started());
    // Both boxes vote every frame: 40 x 0.85 cat over 40 x 0.75 dog.
    assert_eq!(cam.ended_classes(), [Class::Cat]);
    assert_eq!(cam.stats()[0].hits, 40);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_suppressed_box_still_votes_so_the_dominant_dog_wins() {
    // Both boxes every frame; the cat box wins NMS on even frames (0.85 over 0.75) and
    // loses it on odd ones (0.6). Dog 40 x 0.75 = 30 outweighs cat 20 x 0.85 + 20 x 0.6 =
    // 29; counting only the surviving boxes would give cat 17 over dog 15.
    let mut cam = Cam::grouped();
    for frame in 0..40 {
        let cat = if frame % 2 == 0 { 0.85 } else { 0.6 };
        cam.frame(&dog_and_cat(walk_x(frame), 0.75, cat));
        assert!(cam.tracker.tracks().count() <= 1, "frame {frame}");
    }
    assert_eq!(
        cam.tracker.tracks().next().map(|t| t.class),
        Some(Class::Dog)
    );
    cam.empty(20);
    assert_eq!(cam.started().len(), 1);
    assert_eq!(cam.ended_classes(), [Class::Dog]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_box_inside_another_class_box_is_one_animal() {
    // A cat box on the dog's head, well under the IoU threshold but inside the dog box.
    let mut cam = Cam::grouped();
    for frame in 0..30 {
        let x = walk_x(frame);
        let head = Observation {
            class: Class::Cat,
            bbox: BBox::new(x + 0.01, 0.41, 0.05, 0.08),
            score: 0.8,
        };
        cam.frame(&[dog(x, 0.4), head]);
        assert!(cam.tracker.tracks().count() <= 1, "frame {frame}");
    }
    cam.empty(20);
    assert_eq!(cam.started().len(), 1);
    assert_eq!(cam.ended_classes(), [Class::Dog]);
    assert_well_formed(&cam.events);
}

#[test]
fn grouped_dog_and_cat_side_by_side_stay_two_tracks() {
    let mut cam = Cam::grouped();
    for frame in 0..30 {
        let x = walk_x(frame);
        cam.frame(&[dog(x, 0.2), observation(Class::Cat, x + 0.05, 0.6, 0.85)]);
    }
    cam.empty(20);
    let mut classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    classes.sort_by_key(|c| format!("{c:?}"));
    assert_eq!(classes, [Class::Cat, Class::Dog]);
    assert_well_formed(&cam.events);
}

#[test]
fn ptz_move_ends_tracks_and_tracking_restarts_after_settling() {
    let preset_1 = Pose {
        moving: false,
        preset_id: Some(1),
        epoch: 1,
    };
    let mut cam = Cam::with(&TrackerConfig::default(), preset_1);
    for _ in 0..5 {
        cam.frame(&[dog(0.3, 0.4)]);
    }
    let [(first_id, _, _)] = cam.started()[..] else {
        panic!("one track: {:?}", cam.started());
    };
    assert!(matches!(
        cam.events[0],
        TrackEvent::Started {
            preset_id: Some(1),
            pose_epoch: 1,
            ..
        }
    ));
    // A new epoch for the same pose changes nothing.
    let same = Pose {
        epoch: 2,
        ..preset_1
    };
    assert_eq!(cam.tracker.set_pose(same, cam.now), []);
    cam.frame(&[dog(0.3, 0.4)]);
    assert_eq!(cam.started().len(), 1);
    // The head moves: the track ends at its last sighting.
    let last_seen = cam.now - FRAME_MS;
    let moving = Pose {
        moving: true,
        preset_id: None,
        epoch: 3,
    };
    let events = cam.tracker.set_pose(moving, cam.now);
    cam.record(events);
    assert_eq!(cam.ended(), [(first_id, EndReason::PtzMove, last_seen)]);
    // Frames while moving are ignored.
    assert!(!cam.tracker.accepts_frames(cam.now));
    for _ in 0..5 {
        assert_eq!(cam.frame(&[dog(0.5, 0.4)]), []);
    }
    assert_eq!(cam.tracker.tracks().count(), 0);
    // Stopped on preset 2: one more second of settling, then a fresh start.
    let stopped_at = cam.now;
    let preset_2 = Pose {
        moving: false,
        preset_id: Some(2),
        epoch: 4,
    };
    assert_eq!(cam.tracker.set_pose(preset_2, stopped_at), []);
    assert!(!cam.tracker.accepts_frames(stopped_at + 999));
    assert!(cam.tracker.accepts_frames(stopped_at + 1_000));
    for _ in 0..5 {
        assert_eq!(cam.frame(&[dog(0.5, 0.4)]), []);
    }
    assert_eq!(cam.tracker.tracks().count(), 0);
    for _ in 0..3 {
        cam.frame(&[dog(0.5, 0.4)]);
    }
    let starts = cam.started();
    assert_eq!(starts.len(), 2);
    let (second_id, _, start_ms) = starts[1];
    assert_ne!(second_id, first_id);
    assert_eq!(start_ms, stopped_at + 1_000);
    assert!(cam.events.iter().any(|e| matches!(
        e,
        TrackEvent::Started { track_id, preset_id: Some(2), pose_epoch: 4, .. } if *track_id == second_id
    )));
    assert_eq!(cam.tracker.pose(), preset_2);
    assert_well_formed(&cam.events);
}

/// Node learns the startup preset from the PTZ pose log a few seconds after launch and reports
/// it as a stationary pose: that is not a move (task #109). Tracks keep their ids, frames are
/// not gated, and the learnt preset's zones apply from then on.
#[test]
fn a_learnt_startup_preset_is_not_a_move() {
    let unknown = Pose {
        moving: false,
        preset_id: None,
        epoch: 0,
    };
    let mut cam = Cam::with(&TrackerConfig::default(), unknown);
    let whole = || rect(0.0, 0.0, 1.0, 1.0);
    cam.tracker
        .set_zones(vec![zone(7, Some(3), ZoneKind::Include, whole())]);
    for _ in 0..5 {
        cam.frame(&[dog(0.3, 0.4)]);
    }
    let [(id, _, _)] = cam.started()[..] else {
        panic!("one track: {:?}", cam.started());
    };
    assert_eq!(cam.zone_events(id), [], "no preset known yet");

    let learnt = Pose {
        moving: false,
        preset_id: Some(3),
        epoch: 1,
    };
    let events = cam.tracker.report_pose(learnt, cam.now);
    cam.record(events);
    assert_eq!(cam.ended(), []);
    assert_eq!(cam.tracker.pose(), learnt);
    assert!(cam.tracker.accepts_frames(cam.now));
    let relabelled_at = cam.now;
    for _ in 0..5 {
        cam.frame(&[dog(0.3, 0.4)]);
    }
    assert_eq!(cam.started().len(), 1, "the same track goes on");
    assert_eq!(cam.zone_events(id), [(true, 7, relabelled_at)]);

    // The same report again, and a new epoch of it, change nothing.
    assert_eq!(cam.tracker.report_pose(learnt, cam.now), []);
    let again = Pose { epoch: 2, ..learnt };
    assert_eq!(cam.tracker.report_pose(again, cam.now), []);

    // A real move still ends the track.
    let moving = Pose {
        moving: true,
        preset_id: None,
        epoch: 3,
    };
    let events = cam.tracker.report_pose(moving, cam.now);
    cam.record(events);
    assert_eq!(cam.ended().len(), 1);
    assert_eq!(cam.ended()[0].1, EndReason::PtzMove);
    assert!(!cam.tracker.accepts_frames(cam.now));
    assert_well_formed(&cam.events);
}

fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<Point> {
    vec![
        Point::new(x0, y0),
        Point::new(x1, y0),
        Point::new(x1, y1),
        Point::new(x0, y1),
    ]
}

fn zone(id: i64, preset_id: Option<i64>, kind: ZoneKind, polygon: Vec<Point>) -> Zone<Class> {
    Zone {
        id,
        preset_id,
        kind,
        polygon,
        inertia: 3,
        classes: None,
    }
}

#[test]
fn zone_inertia_dates_enter_and_exit_and_ignores_jitter() {
    let mut cam = Cam::new();
    // The right part of the frame; the dog's bottom-centre is x + 0.06.
    cam.tracker.set_zones(vec![zone(
        5,
        None,
        ZoneKind::Include,
        rect(0.51, 0.0, 1.0, 1.0),
    )]);
    let mut xs: Vec<f64> = (0..15).map(walk_x).map(|x| x + 0.1).collect(); // 0.20 .. 0.62
    xs.extend([0.62; 5]);
    xs.extend((1..=7).map(|j| 0.62 - 0.03 * f64::from(j))); // back to 0.41
    xs.extend([0.44, 0.46, 0.44, 0.46, 0.46, 0.44, 0.42]); // never 3 frames in a row inside
    xs.extend([0.44, 0.46, 0.49, 0.52]); // and in again to stay
    for x in &xs {
        cam.frame(&[dog(*x, 0.4)]);
    }
    let last_seen = cam.now - FRAME_MS;
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let id = cam.started()[0].0;
    let at = |frame: i64| T0 + frame * FRAME_MS;
    assert_eq!(
        cam.zone_events(id),
        [
            (true, 5, at(9)),      // first frame with the bottom-centre inside
            (false, 5, at(25)),    // first frame outside again
            (true, 5, at(35)),     // three in a row only from frame 35
            (false, 5, last_seen)  // the track ends inside
        ]
    );
    assert_eq!(cam.ended(), [(id, EndReason::Shutdown, last_seen)]);
    assert_well_formed(&cam.events);
}

#[test]
fn exclude_mask_drops_detections_for_its_classes_only() {
    let mut cam = Cam::new();
    let mask = zone(1, None, ZoneKind::Exclude, rect(0.0, 0.5, 0.5, 1.0));
    cam.tracker.set_zones(vec![mask.clone()]);
    // Bottom-centre (0.26, 0.6) is masked.
    for _ in 0..10 {
        cam.frame(&[dog(0.2, 0.4)]);
    }
    assert_eq!(cam.events, []);
    assert_eq!(cam.tracker.tracks().count(), 0);
    // Outside the mask the same dog is tracked.
    for _ in 0..3 {
        cam.frame(&[dog(0.6, 0.4)]);
    }
    assert_eq!(cam.started().len(), 1);
    // A mask for people only lets dogs through.
    let people_only = Zone {
        classes: Some(vec![Class::Person]),
        ..mask
    };
    cam.tracker.set_zones(vec![people_only]);
    for _ in 0..3 {
        cam.frame(&[
            dog(0.6, 0.4),
            dog(0.2, 0.4),
            observation(Class::Person, 0.25, 0.45, 0.9),
        ]);
    }
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Dog, Class::Dog]);
    assert_well_formed(&cam.events);
}

#[test]
fn zones_follow_the_preset_and_off_preset_has_none() {
    let mut cam = Cam::with(
        &TrackerConfig::default(),
        Pose {
            moving: false,
            preset_id: Some(1),
            epoch: 1,
        },
    );
    let whole = || rect(0.0, 0.0, 1.0, 1.0);
    cam.tracker.set_zones(vec![
        zone(1, Some(1), ZoneKind::Include, whole()),
        zone(2, Some(2), ZoneKind::Include, whole()),
        zone(3, Some(2), ZoneKind::Exclude, rect(0.0, 0.0, 0.5, 1.0)),
    ]);
    for _ in 0..3 {
        cam.frame(&[dog(0.2, 0.4)]);
    }
    let on_preset_1 = cam.started()[0].0;
    assert_eq!(cam.zone_events(on_preset_1), [(true, 1, T0)]);

    let go_to = |cam: &mut Cam, preset_id: Option<i64>, epoch: u64| {
        let moving = cam.tracker.set_pose(
            Pose {
                moving: true,
                preset_id: None,
                epoch,
            },
            cam.now,
        );
        cam.record(moving);
        let stopped = Pose {
            moving: false,
            preset_id,
            epoch: epoch + 1,
        };
        assert_eq!(cam.tracker.set_pose(stopped, cam.now), []);
        cam.now += 1_000;
    };
    // Preset 2: the left half is masked, the right half is zone 2.
    go_to(&mut cam, Some(2), 2);
    for _ in 0..3 {
        cam.frame(&[dog(0.2, 0.4)]);
    }
    assert_eq!(cam.started().len(), 1, "masked on preset 2");
    for _ in 0..3 {
        cam.frame(&[dog(0.6, 0.4)]);
    }
    let on_preset_2 = cam.started()[1].0;
    assert_eq!(cam.zone_events(on_preset_2).len(), 1);
    assert_eq!(cam.zone_events(on_preset_2)[0].1, 2);
    // Off-preset: no zones and no mask.
    go_to(&mut cam, None, 4);
    for _ in 0..3 {
        cam.frame(&[dog(0.2, 0.4)]);
    }
    let off_preset = cam.started()[2].0;
    assert_eq!(cam.zone_events(off_preset), []);
    assert_well_formed(&cam.events);
}

#[test]
fn area_and_score_filters() {
    let mut cam = Cam::new();
    let tiny = Observation {
        class: Class::Dog,
        bbox: BBox::new(0.1, 0.1, 0.01, 0.01),
        score: 0.9,
    };
    let huge = Observation {
        class: Class::Dog,
        bbox: BBox::new(0.05, 0.05, 0.9, 0.9),
        score: 0.9,
    };
    for _ in 0..5 {
        cam.frame(&[tiny, huge]);
    }
    assert_eq!(cam.tracker.tracks().count(), 0);
    // People need 0.8 to start here; dogs keep the defaults.
    let strict = ClassFilter {
        min_score: 0.8,
        ..ClassFilter::default()
    };
    cam.tracker
        .set_filters(FilterSettings::default().with_class(Class::Person, strict));
    for _ in 0..5 {
        cam.frame(&[
            observation(Class::Person, 0.6, 0.4, 0.75),
            observation(Class::Dog, 0.2, 0.4, 0.7),
        ]);
    }
    let classes: Vec<Class> = cam.started().iter().map(|s| s.1).collect();
    assert_eq!(classes, [Class::Dog]);
    // Once confirmed, low-score detections (second pass) keep the dog alive.
    for _ in 0..20 {
        cam.frame(&[observation(Class::Dog, 0.2, 0.4, 0.35)]);
    }
    assert_eq!(cam.ended(), []);
    let id = cam.started()[0].0;
    assert!(
        cam.samples(id)
            .iter()
            .any(|s| (s.score - 0.35).abs() < 1e-9)
    );
    assert_well_formed(&cam.events);
}

#[test]
fn max_duration_splits_a_long_track_without_a_gap() {
    let config = TrackerConfig {
        lifecycle: LifecycleConfig {
            max_duration_ms: 10_000,
            ..LifecycleConfig::default()
        },
        ..TrackerConfig::default()
    };
    let mut cam = Cam::with(&config, Pose::default());
    cam.tracker.set_zones(vec![zone(
        9,
        None,
        ZoneKind::Include,
        rect(0.0, 0.0, 1.0, 1.0),
    )]);
    for _ in 0..125 {
        cam.frame(&[dog(0.3, 0.4)]);
    }
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let starts: Vec<i64> = cam.started().iter().map(|s| s.2 - T0).collect();
    assert_eq!(starts, [0, 10_000, 20_000]);
    let ends: Vec<(EndReason, i64)> = cam.ended().iter().map(|e| (e.1, e.2 - T0)).collect();
    assert_eq!(
        ends,
        [
            (EndReason::MaxDuration, 10_000),
            (EndReason::MaxDuration, 20_000),
            (EndReason::Shutdown, 24_800)
        ]
    );
    // Each part is in the zone for its whole length.
    for (id, _, start_ms) in cam.started() {
        let zones = cam.zone_events(id);
        assert_eq!(zones.len(), 2);
        assert_eq!(zones[0], (true, 9, start_ms));
    }
    assert_well_formed(&cam.events);
}

#[test]
fn end_all_reports_confirmed_tracks_and_forgets_tentative_ones() {
    let mut cam = Cam::new();
    for _ in 0..3 {
        cam.frame(&[dog(0.2, 0.4)]);
    }
    cam.frame(&[dog(0.2, 0.4), observation(Class::Cat, 0.7, 0.4, 0.9)]);
    assert_eq!(cam.tracker.tracks().count(), 2);
    let events = cam.tracker.end_all(EndReason::Paused);
    let ends = ended(&events);
    assert_eq!(ends.len(), 1);
    assert_eq!(
        (ends[0].1, ends[0].2),
        (EndReason::Paused, cam.now - FRAME_MS)
    );
    cam.record(events);
    assert_eq!(cam.tracker.tracks().count(), 0);
    assert!(!cam.tracker.has_confirmed(Class::Dog));
    assert_well_formed(&cam.events);
}

#[test]
fn the_sub_view_does_not_lose_a_small_track_and_tiles_do_not_lose_a_large_one() {
    let mut cam = Cam::new();
    // A distant dog walks right at 0.05 of the width per second; crops around it find it,
    // 0.1 high. It has moved enough to confirm on the fifth detection.
    let walk = |frame: i32| 0.3 + 0.01 * f64::from(frame);
    let crop_at = |x: f64| View::crop(BBox::new(x - 0.1, 0.2, 0.3, 0.5));
    for frame in 0..6 {
        cam.view(&[small_dog(walk(frame), 0.4)], crop_at(walk(frame)));
        assert_eq!(cam.started().len(), usize::from(frame >= 4));
    }
    let [(id, Class::Dog, T0)] = cam.started()[..] else {
        panic!("one dog from the first crop: {:?}", cam.started());
    };
    // Two seconds of substream frames without it: the substream cannot see it.
    cam.empty_view(10, View::sub());
    assert_eq!(cam.state_at(walk(5)), Some(TrackState::Confirmed));
    // A whole-frame tile pass without it: lost.
    cam.empty_view(1, View::tile());
    assert_eq!(cam.state_at(walk(5)), Some(TrackState::Lost));
    // Seen by a tile pass again within 3 s, further along: the same track carries on.
    cam.view(&[small_dog(walk(17), 0.4)], View::tile());
    assert_eq!(cam.state_at(walk(17)), Some(TrackState::Confirmed));
    assert_eq!(cam.started().len(), 1);
    assert_eq!(cam.ended(), []);

    // A dog half the frame high: a tile pass (which drops such boxes) does not lose it,
    // a substream frame does.
    let big = Observation {
        class: Class::Cat,
        bbox: BBox::new(0.1, 0.3, 0.3, 0.5),
        score: 0.9,
    };
    for _ in 0..3 {
        cam.view(&[big], View::sub());
    }
    assert_eq!(cam.started().len(), 2);
    cam.empty_view(1, View::tile());
    assert_eq!(cam.state_at(0.1), Some(TrackState::Confirmed));
    cam.empty_view(1, View::sub());
    assert_eq!(cam.state_at(0.1), Some(TrackState::Lost));
    assert!(cam.ended().iter().all(|e| e.0 != id));
    assert_well_formed(&cam.events);
}

#[test]
fn the_crop_view_leaves_tracks_outside_it_alone() {
    let mut cam = Cam::new();
    for _ in 0..3 {
        cam.frame(&[dog(0.1, 0.4), dog(0.7, 0.4)]);
    }
    assert_eq!(cam.started().len(), 2);
    let left = View::crop(BBox::new(0.0, 0.2, 0.4, 0.6));
    cam.view(&[dog(0.1, 0.4)], left);
    assert_eq!(cam.state_at(0.1), Some(TrackState::Confirmed));
    assert_eq!(cam.state_at(0.7), Some(TrackState::Confirmed));
    // The crop misses the left dog: only that one is lost.
    cam.view(&[], left);
    assert_eq!(cam.state_at(0.1), Some(TrackState::Lost));
    assert_eq!(cam.state_at(0.7), Some(TrackState::Confirmed));
    assert_eq!(cam.ended(), []);
    assert_well_formed(&cam.events);
}

#[test]
fn the_crop_view_leaves_tracks_it_cannot_contain_alone() {
    let mut cam = Cam::new();
    // A person half the frame high, sitting by a small dog: tracked from the substream.
    let person = Observation {
        class: Class::Person,
        bbox: BBox::new(0.3, 0.2, 0.2, 0.5),
        score: 0.9,
    };
    for _ in 0..3 {
        cam.frame(&[person]);
    }
    assert_eq!(cam.started().len(), 1);
    // A crop around the dog holds the person's centre but is smaller than the person: it
    // drops the person's box as cut, so it does not lose the person.
    let crop = View::crop(BBox::new(0.3, 0.3, 0.25, 0.3));
    cam.empty_view(10, crop);
    assert_eq!(cam.state_at(0.3), Some(TrackState::Confirmed));

    // A dog whose box an interior crop edge cuts, though its centre is in the crop: not
    // lost either; a crop holding the whole box loses it.
    let mut cam = Cam::new();
    for _ in 0..3 {
        cam.frame(&[dog(0.1, 0.4)]);
    }
    cam.empty_view(5, View::crop(BBox::new(0.15, 0.2, 0.4, 0.6)));
    assert_eq!(cam.state_at(0.1), Some(TrackState::Confirmed));
    cam.empty_view(1, View::crop(BBox::new(0.05, 0.2, 0.4, 0.6)));
    assert_eq!(cam.state_at(0.1), Some(TrackState::Lost));
    assert_eq!(cam.ended(), []);
    assert_well_formed(&cam.events);
}

/// The detector jitters a little around a spot.
fn jitter(i: i64) -> f64 {
    if i % 2 == 0 { 0.002 } else { -0.002 }
}

#[test]
fn a_static_main_only_track_is_never_reported_and_its_spot_is_masked() {
    let mut cam = Cam::new();
    let statue = |i: i64| small_dog(0.5 + jitter(i), 0.5);
    // Tile passes see a 0.9 "dog" that never moves, for the whole 60 s hold.
    let mut i = 0;
    while cam.now - T0 <= 60_000 {
        cam.view(&[statue(i)], View::tile());
        i += 1;
        if cam.now - T0 == 30_000 {
            let held = cam.tracker.tracks().next().expect("held track");
            assert_eq!((held.state, held.start_ms), (TrackState::Tentative, T0));
        }
    }
    assert_eq!(cam.tracker.static_masked(), 0);
    // The next frame drops it and masks its spot; its own detection is already discarded.
    cam.view(&[statue(i)], View::tile());
    assert_eq!(cam.tracker.static_masked(), 1);
    assert_eq!(cam.tracker.tracks().count(), 0);
    // Tiles and crops there are discarded from now on.
    let crop = View::crop(BBox::new(0.4, 0.4, 0.3, 0.3));
    for i in 0..20 {
        cam.view(&[statue(i)], View::tile());
        cam.view(&[statue(i)], crop);
    }
    assert_eq!(cam.tracker.tracks().count(), 0);
    assert_eq!(cam.events, []);
    // The substream is never masked.
    cam.view(&[statue(0)], View::sub());
    assert_eq!(cam.tracker.tracks().count(), 1);
}

#[test]
fn a_main_only_track_that_moves_confirms_from_its_first_detection() {
    let mut cam = Cam::new();
    // Resting for 20 s: held.
    for i in 0..100 {
        assert_eq!(
            cam.view(&[small_dog(0.5 + jitter(i), 0.5)], View::tile()),
            []
        );
    }
    assert!(!cam.tracker.has_confirmed(Class::Dog));
    // Then it gets up and walks right, followed by crops.
    let mut x = 0.5;
    let mut started = Vec::new();
    for _ in 0..5 {
        x += 0.01;
        let events = cam.view(
            &[small_dog(x, 0.5)],
            View::crop(BBox::new(x - 0.1, 0.4, 0.3, 0.3)),
        );
        if started.is_empty() {
            started = events;
        }
    }
    // 0.04 of the width is 0.035 of the diagonal: confirmed on the fourth step.
    let moved_at = T0 + 103 * FRAME_MS;
    let [(id, Class::Dog, T0)] = cam.started()[..] else {
        panic!("one dog from the first detection: {:?}", cam.started());
    };
    // The samples it held back come out with Started.
    let held: Vec<i64> = started
        .iter()
        .filter_map(|e| match e {
            TrackEvent::Sample { sample, .. } => Some(sample.ts_ms),
            _ => None,
        })
        .collect();
    assert!(
        held.len() >= 3 && held.iter().all(|&ts| ts < moved_at),
        "{held:?}"
    );
    assert!(
        cam.samples(id)
            .iter()
            .all(|s| s.ts_ms <= moved_at + 4 * FRAME_MS)
    );
    assert_eq!(cam.tracker.static_masked(), 0);
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let [stats] = cam.stats()[..] else {
        panic!("one end: {:?}", cam.ended());
    };
    assert_eq!(
        stats.hits_by_source,
        SourceHits {
            sub: 0,
            tile: 100,
            crop: 5
        }
    );
    assert_well_formed(&cam.events);
}

#[test]
fn a_track_the_substream_sees_confirms_without_moving_as_in_phase_2() {
    let mut cam = Cam::new();
    let resting = small_dog(0.5, 0.5);
    cam.view(&[resting], View::sub());
    cam.view(&[resting], View::tile());
    let events = cam.view(&[resting], View::tile());
    assert_eq!(
        started(&events).iter().map(|s| s.2).collect::<Vec<_>>(),
        [T0]
    );

    // Tiles alone: a resting dog taller than the substream limit confirms too.
    let mut cam = Cam::new();
    let tall = Observation {
        class: Class::Dog,
        bbox: BBox::new(0.2, 0.3, 0.1, 0.2),
        score: 0.9,
    };
    for _ in 0..3 {
        cam.view(&[tall], View::tile());
    }
    assert_eq!(cam.started().len(), 1);
    assert_well_formed(&cam.events);
}

/// One tile-pass detection at `obs`, then nothing until its tentative track is dropped.
fn flicker(cam: &mut Cam, obs: Observation<Class>) {
    cam.view(&[obs], View::tile());
    cam.empty_view(9, View::tile());
}

#[test]
fn three_main_only_drops_at_one_spot_mask_it() {
    let mut cam = Cam::new();
    let blip = small_dog(0.3, 0.6);
    flicker(&mut cam, blip);
    // Elsewhere, and from the substream: neither counts.
    flicker(&mut cam, small_dog(0.7, 0.2));
    cam.view(&[blip], View::sub());
    cam.empty_view(9, View::sub());
    flicker(&mut cam, small_dog(0.301, 0.6));
    assert_eq!(cam.tracker.static_masked(), 0);
    assert_eq!(cam.tracker.tracks().count(), 0);
    flicker(&mut cam, blip);
    assert_eq!(cam.tracker.static_masked(), 1);
    cam.view(&[blip], View::tile());
    assert_eq!(cam.tracker.tracks().count(), 0);
    assert_eq!(cam.events, []);
}

#[test]
fn a_confirmed_track_keeps_its_detections_on_a_masked_spot() {
    let mut cam = Cam::new();
    // The dog's bed gets masked by blips there.
    let bed = small_dog(0.3, 0.6);
    for _ in 0..3 {
        flicker(&mut cam, bed);
    }
    assert_eq!(cam.tracker.static_masked(), 1);
    // A small dog walks in from the left, seen by tile passes only: confirmed on the way.
    for i in 0..=10 {
        cam.view(&[small_dog(0.2 + 0.01 * f64::from(i), 0.6)], View::tile());
    }
    assert_eq!(cam.started().len(), 1);
    // It lies down on the bed for 20 s: every detection there still continues it.
    for i in 0..100 {
        cam.view(&[small_dog(0.3 + jitter(i), 0.6)], View::tile());
    }
    let [dog] = cam.tracker.tracks().collect::<Vec<_>>()[..] else {
        panic!("one track");
    };
    assert_eq!(dog.state, TrackState::Confirmed);
    assert_eq!(dog.last_seen_ms, cam.now - FRAME_MS);
    assert_eq!(cam.ended(), []);
    // A new track still cannot start there.
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    cam.view(&[bed], View::tile());
    assert_eq!(cam.tracker.tracks().count(), 0);
    assert_well_formed(&cam.events);
}

#[test]
fn a_ptz_move_clears_the_static_mask() {
    let preset = |preset_id, epoch| Pose {
        moving: false,
        preset_id: Some(preset_id),
        epoch,
    };
    let mut cam = Cam::with(&TrackerConfig::default(), preset(1, 1));
    let blip = small_dog(0.3, 0.6);
    for _ in 0..3 {
        flicker(&mut cam, blip);
    }
    assert_eq!(cam.tracker.static_masked(), 1);
    let moving = Pose {
        moving: true,
        preset_id: None,
        epoch: 2,
    };
    cam.tracker.set_pose(moving, cam.now);
    assert_eq!(cam.tracker.static_masked(), 0);
    cam.tracker.set_pose(preset(2, 3), cam.now);
    cam.now += 1_000;
    cam.view(&[blip], View::tile());
    assert_eq!(cam.tracker.tracks().count(), 1);
}

#[test]
fn track_stats_count_hits_by_source() {
    let mut cam = Cam::new();
    let resting = dog(0.3, 0.4);
    let crop = View::crop(BBox::new(0.2, 0.3, 0.35, 0.4));
    let views = [View::sub(); 3].into_iter().chain([View::tile(); 2]);
    for view in views.chain([crop; 4]) {
        cam.view(&[resting], view);
    }
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let [stats] = cam.stats()[..] else {
        panic!("one end: {:?}", cam.ended());
    };
    assert_eq!(stats.hits, 9);
    assert_eq!(
        stats.hits_by_source,
        SourceHits {
            sub: 3,
            tile: 2,
            crop: 4
        }
    );
    assert_well_formed(&cam.events);
}

#[test]
fn stale_frames_are_dropped_and_late_ones_clamped() {
    let mut cam = Cam::new();
    let at = |cam: &mut Cam, ts: i64, dets: &[Observation<Class>], view: View| {
        let events = cam.tracker.update_view(ts, dets, view);
        cam.record(events);
    };
    for ts in [T0, T0 + 200, T0 + 400] {
        at(&mut cam, ts, &[dog(0.3, 0.4)], View::sub());
    }
    assert_eq!(cam.started().len(), 1);
    // The main clock lags 250 ms: taken at the newest time instead.
    let crop = View::crop(BBox::new(0.2, 0.3, 0.35, 0.4));
    at(&mut cam, T0 + 150, &[dog(0.3, 0.4)], crop);
    let track = cam.tracker.tracks().next().expect("track");
    assert_eq!(track.last_seen_ms, T0 + 400);
    assert_eq!(cam.tracker.stale_frames(), 0);
    // 350 ms behind: dropped, detections and all.
    at(&mut cam, T0 + 50, &[dog(0.7, 0.4)], View::tile());
    assert_eq!(cam.tracker.stale_frames(), 1);
    assert_eq!(cam.tracker.tracks().count(), 1);
    assert!(!cam.tracker.drop_stale(T0 + 100));
    assert!(cam.tracker.drop_stale(T0 + 99));
    assert_eq!(cam.tracker.stale_frames(), 2);
    at(&mut cam, T0 + 600, &[dog(0.3, 0.4)], View::sub());
    assert_eq!(
        cam.tracker.tracks().next().map(|t| t.last_seen_ms),
        Some(T0 + 600)
    );
    // Once every track has ended, a clock may start anywhere.
    let events = cam.tracker.end_all(EndReason::Paused);
    cam.record(events);
    assert!(!cam.tracker.drop_stale(T0));
    assert_eq!(cam.ended().len(), 1);
    assert_well_formed(&cam.events);
}

/// Body length of the test boxes in x, in normalised width: 0.12 wide at a 16:9 frame is
/// 0.12 * 16/9 of the height, longer than the 0.2 height, so 1 body length per second is
/// 0.12 of the width per second.
const BODY_X: f64 = 0.12;

/// The speed of the last sample of the only track after it walked at `bl_per_s` for
/// `seconds` at `fps` frames per second.
fn walked_speed(bl_per_s: f64, seconds: f64, fps: i64) -> f64 {
    let mut cam = Cam::new();
    let step = bl_per_s * BODY_X / fps as f64;
    #[allow(clippy::cast_possible_truncation)] // a few seconds of frames
    let frames = (seconds * fps as f64).round() as i32;
    for i in 0..=frames {
        cam.now = T0 + i64::from(i) * 1_000 / fps;
        cam.frame(&[dog(0.02 + step * f64::from(i), 0.4)]);
    }
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let id = cam.started()[0].0;
    cam.samples(id).last().expect("sample").speed
}

#[test]
fn speed_is_in_body_lengths_per_second() {
    // 3 BL/s moves a box most of its own width per frame at 5 fps, too far to match: 10 fps.
    for (bl, fps) in [(0.5, 5), (1.0, 5), (3.0, 10)] {
        let speed = walked_speed(bl, 2.0, fps);
        assert!(
            (speed - bl).abs() <= bl * 0.1,
            "{bl} BL/s measured as {speed}"
        );
    }
}

#[test]
fn a_still_box_has_no_speed_and_the_first_sample_is_zero() {
    assert!(walked_speed(0.0, 3.0, 5) < 0.05);
    let mut cam = Cam::new();
    cam.frame(&[dog(walk_x(0), 0.4)]);
    cam.frame(&[dog(walk_x(1), 0.4)]);
    let first = match &cam.frame(&[dog(walk_x(2), 0.4)])[0] {
        TrackEvent::Started { first, .. } => *first,
        other => panic!("expected Started, got {other:?}"),
    };
    assert!(first.speed < 1e-9, "{}", first.speed);
}

#[test]
fn max_speed_is_the_highest_sample_speed_of_the_track() {
    let mut cam = Cam::new();
    // Walk at 1 BL/s then run at 3 BL/s.
    let mut x = 0.05;
    for i in 0..30 {
        x += if i < 15 { 0.024 } else { 0.072 } * 0.5;
        cam.frame(&[dog(x * 2.0, 0.4)]);
    }
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let stats = cam.stats()[0];
    assert!(stats.max_speed > 1.5, "{}", stats.max_speed);
    let id = cam.started()[0].0;
    let top = cam
        .samples(id)
        .iter()
        .map(|s| s.speed)
        .fold(0.0_f64, f64::max);
    assert!(stats.max_speed >= top - 1e-9);
}

#[test]
fn a_view_change_does_not_spike_the_speed() {
    // 1 BL/s at 5 fps from the substream, a tile pass with a tighter box once a second.
    let mut cam = Cam::new();
    for i in 0..35_i32 {
        let x = 0.05 + BODY_X * f64::from(i) * 0.2;
        if i % 5 == 4 {
            let tight = Observation {
                class: Class::Dog,
                bbox: BBox::new(x + 0.005, 0.41, 0.11, 0.18),
                score: 0.9,
            };
            cam.view(&[tight], View::tile());
        } else {
            cam.view(&[dog(x, 0.4)], View::sub());
        }
    }
    let events = cam.tracker.end_all(EndReason::Shutdown);
    cam.record(events);
    let id = cam.started()[0].0;
    let samples = cam.samples(id);
    assert!(samples.len() > 5);
    for sample in &samples {
        assert!(sample.speed < 1.5, "spiked to {} BL/s", sample.speed);
    }
    assert!(cam.stats()[0].max_speed < 1.5);
}
