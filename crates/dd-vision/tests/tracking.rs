//! Tracking scenarios from the phase 2 test plan: the per-camera tracker driven with
//! synthetic detections (no model needed) at the idle 5 fps unless stated otherwise.

use std::collections::HashMap;

use dd_vision::track::{
    BBox, CameraTracker, ClassFilter, EndReason, FilterSettings, LifecycleConfig, Observation,
    Point, Pose, Sample, TrackEvent, TrackState, TrackerConfig, Zone, ZoneKind,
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
        Self::with(TrackerConfig::default(), Pose::default())
    }

    fn with(config: TrackerConfig, pose: Pose) -> Self {
        Self {
            tracker: CameraTracker::new(config, FilterSettings::default(), pose),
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
}

/// The protocol relies on this: per track, `Started` first, samples in time order, zone
/// enters and exits alternating, every zone left before `Ended`, nothing after `Ended`,
/// and the moving and stationary time adding up to the duration.
fn assert_well_formed(events: &[TrackEvent<Class>]) {
    let mut seen: HashMap<Uuid, Seen> = HashMap::new();
    for event in events {
        let track = seen.entry(event.track_id()).or_default();
        assert!(!track.ended, "event after Ended: {event:?}");
        if let TrackEvent::Started {
            start_ms, first, ..
        } = event
        {
            assert_eq!(track.started, None, "started twice: {event:?}");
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
            TrackEvent::Ended { end_ms, stats, .. } => {
                assert_eq!(track.inside, Vec::<i64>::new(), "ended inside a zone");
                assert!(*end_ms >= track.last_ts);
                assert_eq!(stats.moving_ms + stats.stationary_ms, end_ms - start_ms);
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
fn ptz_move_ends_tracks_and_tracking_restarts_after_settling() {
    let preset_1 = Pose {
        moving: false,
        preset_id: Some(1),
        epoch: 1,
    };
    let mut cam = Cam::with(TrackerConfig::default(), preset_1);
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
        TrackerConfig::default(),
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
    let mut cam = Cam::with(config, Pose::default());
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
