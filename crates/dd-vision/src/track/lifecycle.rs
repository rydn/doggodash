//! Track lifecycle: tentative, confirmed, lost (moving or stationary), ended.
//!
//! Time-based, not frame-based, because the frame rate changes (2 to 10 fps):
//! - a new track is tentative (never reported) until it has `min_hits` detections and the
//!   median of its last scores reaches its class threshold; a tentative track that is not
//!   confirmed within `tentative_window_ms` of its first detection is dropped unreported;
//! - a confirmed track that is not seen is lost; it ends `max_lost_moving_ms` after it was
//!   last seen, or `max_lost_stationary_ms` when it was stationary, because resting dogs
//!   stop being re-detected;
//! - a track is stationary once its centre stayed within `stationary_enter` of the frame
//!   diagonal and its box overlapped the box of `stationary_window_ms` ago by more than
//!   `stationary_iou`, and moving again once its centre leaves the spot by
//!   `stationary_exit`;
//! - a track longer than `max_duration_ms` ends and continues under a new id, so rows stay
//!   bounded;
//! - a main-only track (never matched to a substream detection, every box under
//!   `main_only_max_h`) also has to move `main_only_move` of the diagonal from its first
//!   detection to confirm, so small static false positives of the main-stream tiles are
//!   never reported. One that meets the score rule without moving is held, tentative, for
//!   `static_hold_ms` from its first detection: it confirms (with everything it held back)
//!   once it moves, or is dropped and its spot masked (see `static_mask.rs`).

use std::collections::VecDeque;

use uuid::{NoContext, Timestamp, Uuid};

use super::bytetrack::{Candidate, Role};
use super::camera::{Pose, SUB_MIN_VISIBLE_H, TrackView, TrackerConfig};
use super::events::{EndReason, Sample, Sampler, StatsAcc, TrackEvent};
use super::filters::{ClassFilter, ScoreHistory};
use super::geometry::{BBox, Point};
use super::kalman::{KalmanConfig, KalmanState};
use super::zones::{TrackZones, ZoneChange, ZoneSet};
use super::{Observation, Source};

/// Lifecycle timing, confirmation and stationary rules.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LifecycleConfig {
    /// Detections a track needs before it can be confirmed.
    pub min_hits: u32,
    /// How many recent scores the confirmation median looks at.
    pub score_history: usize,
    /// A tentative track not confirmed this long after its first detection is dropped.
    pub tentative_window_ms: i64,
    /// A moving track not seen for longer than this ends.
    pub max_lost_moving_ms: i64,
    /// A stationary track not seen for longer than this ends.
    pub max_lost_stationary_ms: i64,
    /// A track this long ends and continues under a new id.
    pub max_duration_ms: i64,
    /// The look-back of the stationary rule.
    pub stationary_window_ms: i64,
    /// Becomes stationary when the centre stayed within this fraction of the frame diagonal.
    pub stationary_enter: f64,
    /// Moving again when the centre leaves the stationary spot by this fraction of the diagonal.
    pub stationary_exit: f64,
    /// Becomes stationary only when the box overlaps the box of one window ago by more than this.
    pub stationary_iou: f64,
    /// Frame width / height, to measure distances on the diagonal (16:9 substream).
    pub frame_aspect: f64,
    /// A track never seen by the substream is main-only while every box is under this height.
    pub main_only_max_h: f64,
    /// A main-only track confirms only once its centre moved this fraction of the frame
    /// diagonal from its first detection.
    pub main_only_move: f64,
    /// How long a main-only track that meets the score rule waits, tentative, to move.
    pub static_hold_ms: i64,
}

impl Default for LifecycleConfig {
    fn default() -> Self {
        Self {
            min_hits: 3,
            score_history: 10,
            tentative_window_ms: 1_500,
            max_lost_moving_ms: 3_000,
            max_lost_stationary_ms: 60_000,
            max_duration_ms: 6 * 60 * 60 * 1_000,
            stationary_window_ms: 10_000,
            stationary_enter: 0.02,
            stationary_exit: 0.04,
            stationary_iou: 0.6,
            frame_aspect: 16.0 / 9.0,
            main_only_max_h: SUB_MIN_VISIBLE_H,
            main_only_move: 0.03,
            static_hold_ms: 60_000,
        }
    }
}

/// Where a live track is in its life (an ended track is gone).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackState {
    /// Not confirmed yet: never reported.
    Tentative,
    /// Confirmed and seen in the latest processed frame.
    Confirmed,
    /// Confirmed but not seen in the latest processed frame.
    Lost,
}

/// The stationary rule over a track's recent detections.
#[derive(Debug, Clone)]
pub(crate) struct Stationarity {
    /// Detections of the last window, plus the newest one at or before its start.
    history: VecDeque<(i64, BBox)>,
    stationary: bool,
    /// Centre where the track became stationary.
    anchor: Point,
}

impl Stationarity {
    fn new(ts_ms: i64, bbox: BBox) -> Self {
        Self {
            history: VecDeque::from([(ts_ms, bbox)]),
            stationary: false,
            anchor: bbox.center(),
        }
    }

    pub(crate) const fn is_stationary(&self) -> bool {
        self.stationary
    }

    /// Add a detection; returns whether the track is stationary now.
    fn observe(&mut self, ts_ms: i64, bbox: BBox, config: &LifecycleConfig) -> bool {
        self.history.push_back((ts_ms, bbox));
        let horizon = ts_ms - config.stationary_window_ms;
        while self.history.len() >= 2 && self.history[1].0 <= horizon {
            self.history.pop_front();
        }
        let center = bbox.center();
        let aspect = config.frame_aspect;
        if self.stationary {
            if center.frame_distance(self.anchor, aspect) > config.stationary_exit {
                self.stationary = false;
            }
        } else if let Some(&(oldest_ms, oldest_box)) = self.history.front()
            && oldest_ms <= horizon
            && bbox.iou(oldest_box) > config.stationary_iou
            && self
                .history
                .iter()
                .all(|(_, b)| b.center().frame_distance(center, aspect) < config.stationary_enter)
        {
            self.stationary = true;
            self.anchor = center;
        }
        self.stationary
    }
}

/// What the camera tracker does with a track whose time is up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Expiry {
    /// Tentative: forget it, unreported.
    Drop,
    /// Lost for too long: end it.
    End,
}

/// Time constant of the speed smoothing, in seconds.
const SPEED_TAU_S: f64 = 1.0;

/// One live track.
#[derive(Debug)]
pub(crate) struct Track<C> {
    pub(crate) id: Uuid,
    pub(crate) class: C,
    pub(crate) state: TrackState,
    pub(crate) start_ms: i64,
    kalman: KalmanState,
    kalman_ts_ms: i64,
    /// Smoothed speed in body lengths per second; `None` until the second observation.
    speed: Option<f64>,
    last: Sample,
    preset_id: Option<i64>,
    pose_epoch: u64,
    first: Sample,
    scores: ScoreHistory,
    motion: Stationarity,
    zones: TrackZones,
    sampler: Sampler,
    stats: StatsAcc,
    /// Source of the latest detection.
    last_source: Source,
    /// Centre of the first detection (of the whole track, not of a `MaxDuration` part).
    origin: Point,
    /// Never matched to a substream detection, and every box so far under `main_only_max_h`.
    main_only: bool,
    /// The centre moved `main_only_move` from the first detection.
    moved: bool,
    /// Met the score rule while main-only and unmoved: waits `static_hold_ms` to move.
    held: bool,
    /// Events not handed out yet: held while tentative, dropped if it never confirms.
    outbox: Vec<TrackEvent<C>>,
    /// Summed detection scores per class: `class` is the leader (a track of an association
    /// group, such as dog and cat, takes detections of every class of the group).
    votes: Vec<Vote<C>>,
}

/// One class's share of a track's class vote.
#[derive(Debug, Clone, Copy)]
struct Vote<C> {
    class: C,
    /// Scores of main-stream detections and of substream ones the substream detector sees
    /// reliably (at least [`SUB_MIN_VISIBLE_H`] high).
    reliable: f64,
    /// Scores of substream detections under [`SUB_MIN_VISIBLE_H`]: they only count while the
    /// track has no reliable detection (the detector confuses small dogs and cats there).
    small_sub: f64,
}

impl<C: Copy + Eq> Track<C> {
    /// A tentative track from its first detection, from `source`.
    pub(crate) fn new(
        ts_ms: i64,
        obs: &Observation<C>,
        source: Source,
        pose: Pose,
        config: &TrackerConfig,
        zones: &ZoneSet<C>,
    ) -> Self {
        let first = Sample {
            ts_ms,
            bbox: obs.bbox,
            score: obs.score,
            stationary: false,
            speed: 0.0,
        };
        let mut scores = ScoreHistory::new(config.lifecycle.score_history);
        scores.push(obs.score);
        let mut track = Self {
            id: track_id(ts_ms),
            class: obs.class,
            state: TrackState::Tentative,
            start_ms: ts_ms,
            kalman: config.kalman.initiate(obs.bbox.to_xyah()),
            kalman_ts_ms: ts_ms,
            speed: None,
            last: first,
            preset_id: pose.preset_id,
            pose_epoch: pose.epoch,
            first,
            scores,
            motion: Stationarity::new(ts_ms, obs.bbox),
            zones: TrackZones::default(),
            sampler: Sampler::new(&first),
            stats: StatsAcc::new(first, source),
            last_source: source,
            origin: obs.bbox.center(),
            main_only: source != Source::Sub && obs.bbox.h < config.lifecycle.main_only_max_h,
            moved: false,
            held: false,
            outbox: Vec::new(),
            votes: Vec::new(),
        };
        track.vote(obs, source);
        track.observe_zones(zones);
        track
    }

    pub(crate) const fn last_seen_ms(&self) -> i64 {
        self.last.ts_ms
    }

    pub(crate) const fn is_stationary(&self) -> bool {
        self.motion.is_stationary()
    }

    /// The box it was last detected in.
    pub(crate) const fn last_bbox(&self) -> BBox {
        self.last.bbox
    }

    /// Never matched to a substream detection and every box small: only the main-stream
    /// tiles and crops see it.
    pub(crate) const fn is_main_only(&self) -> bool {
        self.main_only
    }

    /// A main-only track that has not moved yet: it may not confirm.
    pub(crate) const fn awaits_motion(&self) -> bool {
        self.is_main_only() && !self.moved
    }

    /// Held for the whole static hold and never moved: a static false positive.
    pub(crate) const fn is_static(&self) -> bool {
        self.held && self.awaits_motion()
    }

    /// It met the score rule but awaits motion: wait the static hold.
    pub(crate) const fn hold(&mut self) {
        self.held = true;
    }

    /// How the track takes part in association.
    pub(crate) fn candidate(&self) -> Candidate<C> {
        let role = match self.state {
            TrackState::Tentative => Role::Tentative,
            TrackState::Confirmed => Role::Tracked,
            TrackState::Lost if self.is_stationary() => Role::LostStationary,
            TrackState::Lost => Role::LostMoving,
        };
        Candidate {
            class: self.class,
            role,
            predicted: self.kalman.bbox(),
            last_seen: self.last.bbox,
        }
    }

    /// Move the Kalman state to the frame time. A lost track stops growing (`ByteTrack`), a
    /// lost stationary one stops moving altogether so it waits where it was last seen.
    pub(crate) fn predict(&mut self, ts_ms: i64, kalman: &KalmanConfig) {
        if self.state == TrackState::Lost {
            if self.is_stationary() {
                self.kalman.stop();
            } else {
                self.kalman.stop_height();
            }
        }
        let dt_s = (ts_ms - self.kalman_ts_ms) as f64 / 1_000.0;
        kalman.predict(&mut self.kalman, dt_s);
        self.kalman_ts_ms = self.kalman_ts_ms.max(ts_ms);
    }

    /// The track was matched to `obs`, from `source`, in the frame at `ts_ms`.
    pub(crate) fn hit(
        &mut self,
        ts_ms: i64,
        obs: &Observation<C>,
        source: Source,
        config: &TrackerConfig,
        zones: &ZoneSet<C>,
    ) {
        config.kalman.update(&mut self.kalman, obs.bbox.to_xyah());
        let lifecycle = &config.lifecycle;
        self.main_only &= source != Source::Sub && obs.bbox.h < lifecycle.main_only_max_h;
        self.moved |= obs
            .bbox
            .center()
            .frame_distance(self.origin, lifecycle.frame_aspect)
            >= lifecycle.main_only_move;
        self.last_source = source;
        if self.state == TrackState::Lost {
            self.state = TrackState::Confirmed;
        }
        let was_stationary = self.is_stationary();
        let stationary = self.motion.observe(ts_ms, obs.bbox, &config.lifecycle);
        let speed = self.update_speed(ts_ms, obs.bbox, lifecycle.frame_aspect);
        let sample = Sample {
            ts_ms,
            bbox: obs.bbox,
            score: obs.score,
            stationary,
            speed,
        };
        self.scores.push(obs.score);
        self.vote(obs, source);
        self.stats
            .add(sample, source, ts_ms - self.last.ts_ms, was_stationary);
        self.last = sample;
        if let Some(ready) = self.sampler.offer(sample, &config.samples) {
            self.push_sample(ready);
        }
        self.observe_zones(zones);
    }

    /// Fold the Kalman velocity (after the update with `bbox`) into the smoothed speed in body
    /// lengths per second: the velocity in height units over the body, `max(w * aspect, h)`.
    fn update_speed(&mut self, ts_ms: i64, bbox: BBox, aspect: f64) -> f64 {
        let body = (bbox.w * aspect).max(bbox.h);
        let instant = if body > 0.0 {
            (self.kalman.mean[4] * aspect).hypot(self.kalman.mean[5]) / body
        } else {
            0.0
        };
        if !instant.is_finite() {
            return self.speed.unwrap_or(0.0);
        }
        let dt_s = (ts_ms - self.last.ts_ms).max(0) as f64 / 1_000.0;
        let next = match self.speed {
            Some(previous) => {
                let alpha = 1.0 - (-dt_s / SPEED_TAU_S).exp();
                previous + alpha * (instant - previous)
            }
            None => instant,
        };
        self.speed = Some(next);
        next
    }

    /// Add `obs`'s score (from `source`) to its class's vote. The class changes only when
    /// another class's vote overtakes the current one; a confirmed track reports it.
    pub(crate) fn vote(&mut self, obs: &Observation<C>, source: Source) {
        let i = self
            .votes
            .iter()
            .position(|v| v.class == obs.class)
            .unwrap_or_else(|| {
                self.votes.push(Vote {
                    class: obs.class,
                    reliable: 0.0,
                    small_sub: 0.0,
                });
                self.votes.len() - 1
            });
        if source == Source::Sub && obs.bbox.h < SUB_MIN_VISIBLE_H {
            self.votes[i].small_sub += obs.score;
        } else {
            self.votes[i].reliable += obs.score;
        }
        let any_reliable = self.votes.iter().any(|v| v.reliable > 0.0);
        let weight = |v: &Vote<C>| {
            if any_reliable {
                v.reliable
            } else {
                v.small_sub
            }
        };
        let current = self
            .votes
            .iter()
            .find(|v| v.class == self.class)
            .map_or(0.0, weight);
        let Some(leader) = self
            .votes
            .iter()
            .max_by(|a, b| weight(a).total_cmp(&weight(b)))
        else {
            return;
        };
        if weight(leader) > current && leader.class != self.class {
            self.class = leader.class;
            if self.state != TrackState::Tentative {
                self.outbox.push(TrackEvent::ClassChanged {
                    track_id: self.id,
                    class: self.class,
                });
            }
        }
    }

    /// The track was not matched in this frame.
    pub(crate) fn miss(&mut self) {
        if self.state == TrackState::Confirmed {
            self.state = TrackState::Lost;
        }
    }

    /// Whether the track's time is up at `ts_ms`.
    pub(crate) fn expiry(&self, ts_ms: i64, config: &LifecycleConfig) -> Option<Expiry> {
        if self.state == TrackState::Tentative {
            let window_ms = if self.held {
                config.static_hold_ms
            } else {
                config.tentative_window_ms
            };
            return (ts_ms - self.start_ms > window_ms).then_some(Expiry::Drop);
        }
        let max_lost_ms = if self.is_stationary() {
            config.max_lost_stationary_ms
        } else {
            config.max_lost_moving_ms
        };
        (ts_ms - self.last_seen_ms() > max_lost_ms).then_some(Expiry::End)
    }

    /// Whether a tentative track meets the median rule (a main-only one also has to move:
    /// see [`Self::awaits_motion`]).
    pub(crate) fn ready_to_confirm(&self, filter: &ClassFilter, min_hits: u32) -> bool {
        self.state == TrackState::Tentative
            && self.stats.hits() >= min_hits
            && self.scores.median().is_some_and(|m| m >= filter.threshold)
    }

    /// Confirm a tentative track: `Started`, then everything it held back.
    pub(crate) fn confirm(&mut self, out: &mut Vec<TrackEvent<C>>) {
        self.state = TrackState::Confirmed;
        out.push(self.started());
        out.append(&mut self.outbox);
    }

    /// Hand out the pending events of a confirmed track.
    pub(crate) fn drain(&mut self, out: &mut Vec<TrackEvent<C>>) {
        if self.state != TrackState::Tentative {
            out.append(&mut self.outbox);
        }
    }

    /// End a confirmed track at its last sighting: the last pending sample, zone exits, `Ended`.
    pub(crate) fn close(&mut self, reason: EndReason, out: &mut Vec<TrackEvent<C>>) {
        if let Some(sample) = self.sampler.flush() {
            self.push_sample(sample);
        }
        let changes: Vec<ZoneChange> = self.zones.exits(self.last_seen_ms()).collect();
        self.push_zone_changes(changes);
        self.outbox.push(TrackEvent::Ended {
            track_id: self.id,
            class: self.class,
            end_ms: self.last_seen_ms(),
            reason,
            stats: self.stats.finish(),
            best: self.stats.best(),
        });
        out.append(&mut self.outbox);
    }

    /// End a long track (`MaxDuration`) at its latest detection and continue it from that
    /// detection under a new id, still confirmed and in the same zones.
    pub(crate) fn split(&mut self, out: &mut Vec<TrackEvent<C>>) {
        self.close(EndReason::MaxDuration, out);
        let first = self.last;
        self.id = track_id(first.ts_ms);
        self.start_ms = first.ts_ms;
        self.first = first;
        self.sampler = Sampler::new(&first);
        self.stats = StatsAcc::new(first, self.last_source);
        out.push(self.started());
        let changes: Vec<ZoneChange> = self.zones.entries(first.ts_ms).collect();
        self.push_zone_changes(changes);
        out.append(&mut self.outbox);
    }

    /// Zones changed: leave the ones that no longer apply.
    pub(crate) fn retain_zones(&mut self, zones: &ZoneSet<C>) {
        let mut changes = Vec::new();
        self.zones
            .retain(zones, self.class, self.last_seen_ms(), &mut changes);
        self.push_zone_changes(changes);
    }

    pub(crate) fn view(&self) -> TrackView<C> {
        TrackView {
            id: self.id,
            class: self.class,
            state: self.state,
            stationary: self.is_stationary(),
            bbox: self.last.bbox,
            predicted: self.kalman.bbox(),
            start_ms: self.start_ms,
            last_seen_ms: self.last_seen_ms(),
        }
    }

    fn started(&self) -> TrackEvent<C> {
        TrackEvent::Started {
            track_id: self.id,
            class: self.class,
            start_ms: self.start_ms,
            preset_id: self.preset_id,
            pose_epoch: self.pose_epoch,
            first: self.first,
        }
    }

    fn push_sample(&mut self, sample: Sample) {
        self.stats.sampled();
        self.outbox.push(TrackEvent::Sample {
            track_id: self.id,
            sample,
        });
    }

    /// Feed the latest detection's bottom-centre to the include zones.
    fn observe_zones(&mut self, zones: &ZoneSet<C>) {
        let mut changes = Vec::new();
        let point = self.last.bbox.bottom_center();
        self.zones
            .observe(zones, self.class, point, self.last.ts_ms, &mut changes);
        self.push_zone_changes(changes);
    }

    fn push_zone_changes(&mut self, changes: Vec<ZoneChange>) {
        let track_id = self.id;
        self.outbox
            .extend(changes.into_iter().map(|change| match change {
                ZoneChange::Enter { zone_id, ts_ms } => TrackEvent::ZoneEnter {
                    track_id,
                    zone_id,
                    ts_ms,
                },
                ZoneChange::Exit { zone_id, ts_ms } => TrackEvent::ZoneExit {
                    track_id,
                    zone_id,
                    ts_ms,
                },
            }));
    }
}

/// A UUID v7 whose time part is the track's start, so ids sort by start time.
fn track_id(start_ms: i64) -> Uuid {
    let ms = u64::try_from(start_ms).unwrap_or(0);
    let nanos = u32::try_from(ms % 1_000).unwrap_or(0) * 1_000_000;
    Uuid::new_v7(Timestamp::from_unix(NoContext, ms / 1_000, nanos))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn still(
        config: &LifecycleConfig,
        motion: &mut Stationarity,
        from_ms: i64,
        to_ms: i64,
        bbox: BBox,
    ) -> bool {
        let mut stationary = false;
        let mut ts = from_ms;
        while ts <= to_ms {
            stationary = motion.observe(ts, bbox, config);
            ts += 200;
        }
        stationary
    }

    #[test]
    fn becomes_stationary_after_a_full_still_window() {
        let config = LifecycleConfig::default();
        let spot = BBox::new(0.4, 0.4, 0.15, 0.2);
        let mut motion = Stationarity::new(0, spot);
        assert!(
            !still(&config, &mut motion, 200, 9_800, spot),
            "needs the whole window"
        );
        assert!(still(&config, &mut motion, 10_000, 10_000, spot));
    }

    #[test]
    fn small_jitter_stays_stationary_and_a_real_move_leaves() {
        let config = LifecycleConfig::default();
        let spot = BBox::new(0.4, 0.4, 0.15, 0.2);
        let mut motion = Stationarity::new(0, spot);
        assert!(still(&config, &mut motion, 200, 10_000, spot));
        // 1 % of the width is well under 4 % of the diagonal.
        assert!(motion.observe(10_200, BBox::new(0.41, 0.4, 0.15, 0.2), &config));
        // 10 % of the width is not.
        assert!(!motion.observe(10_400, BBox::new(0.5, 0.4, 0.15, 0.2), &config));
        // Still at the new spot, but the window still holds the old one.
        assert!(!still(
            &config,
            &mut motion,
            10_600,
            20_200,
            BBox::new(0.5, 0.4, 0.15, 0.2)
        ));
        assert!(still(
            &config,
            &mut motion,
            20_400,
            20_600,
            BBox::new(0.5, 0.4, 0.15, 0.2)
        ));
    }

    #[test]
    fn walking_never_becomes_stationary() {
        let config = LifecycleConfig::default();
        let mut motion = Stationarity::new(0, BBox::new(0.0, 0.4, 0.1, 0.2));
        for i in 1..100 {
            let x = f64::from(i) * 0.008;
            assert!(!motion.observe(i64::from(i) * 200, BBox::new(x, 0.4, 0.1, 0.2), &config));
        }
    }

    #[test]
    fn track_ids_are_v7_and_carry_the_start_time() {
        let id = track_id(1_764_806_400_123);
        assert_eq!(id.get_version_num(), 7);
        let (secs, nanos) = id.get_timestamp().expect("v7 has a timestamp").to_unix();
        assert_eq!((secs, nanos), (1_764_806_400, 123_000_000));
        assert_ne!(track_id(1_764_806_400_123), id);
    }

    /// A confirmed track walking right at 0.15 of the width per second, then lost.
    fn walked_then_lost(stationary: bool) -> (Track<char>, TrackerConfig) {
        let config = TrackerConfig::default();
        let zones = ZoneSet::new(None);
        let at = |i: i32| Observation {
            class: 'd',
            bbox: BBox::new(0.1 + 0.03 * f64::from(i), 0.4, 0.12, 0.2),
            score: 0.9,
        };
        let mut track = Track::new(0, &at(0), Source::Sub, Pose::default(), &config, &zones);
        track.state = TrackState::Confirmed;
        for i in 1..10 {
            let ts = i64::from(i) * 200;
            track.predict(ts, &config.kalman);
            track.hit(ts, &at(i), Source::Sub, &config, &zones);
        }
        // Force the flag: a real stationary track would have slowed down first.
        track.motion.stationary = stationary;
        track.miss();
        (track, config)
    }

    #[test]
    fn a_lost_stationary_track_waits_where_it_was_seen() {
        let (mut track, config) = walked_then_lost(true);
        let seen = track.last.bbox;
        for i in 1..=150 {
            track.predict(1_800 + i * 200, &config.kalman);
        }
        let predicted = track.kalman.bbox();
        assert!(
            (predicted.x - seen.x).abs() < 0.01,
            "drifted to {predicted:?}"
        );
        assert_eq!(track.candidate().role, Role::LostStationary);
    }

    #[test]
    fn a_lost_moving_track_coasts_on_its_velocity() {
        let (mut track, config) = walked_then_lost(false);
        let seen = track.last.bbox;
        for i in 1..=5 {
            track.predict(1_800 + i * 200, &config.kalman);
        }
        let moved = track.kalman.bbox().x - seen.x;
        assert!((moved - 0.15).abs() < 0.02, "moved {moved}");
        assert_eq!(track.candidate().role, Role::LostMoving);
        assert_eq!(track.expiry(1_800 + 3_000, &config.lifecycle), None);
        assert_eq!(
            track.expiry(1_800 + 3_001, &config.lifecycle),
            Some(Expiry::End)
        );
    }
}
