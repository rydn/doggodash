//! The per-camera tracker the daemon drives: PTZ gating, detection filters and the exclude
//! mask, `ByteTrack` association, the track lifecycle, zones and track events.
//!
//! PTZ: while the head moves no track survives and frames are ignored. Once it stops, frames
//! are ignored for `ptz_settle_ms` more, then tracking starts afresh with the zones of the
//! new preset; nothing is re-associated across a move.

use uuid::Uuid;

use super::Observation;
use super::bytetrack::{AssocConfig, Candidate, associate};
use super::events::{EndReason, SampleConfig, TrackEvent};
use super::filters::{FilterSettings, admit};
use super::geometry::BBox;
use super::kalman::KalmanConfig;
use super::lifecycle::{Expiry, LifecycleConfig, Track, TrackState};
use super::zones::{Zone, ZoneSet};

/// Everything tunable about tracking; the defaults are the phase 2 design values.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrackerConfig {
    /// Association thresholds.
    pub assoc: AssocConfig,
    /// Lifecycle timing, confirmation and stationary rules.
    pub lifecycle: LifecycleConfig,
    /// Kalman noise model.
    pub kalman: KalmanConfig,
    /// Sample downsampling.
    pub samples: SampleConfig,
    /// After a PTZ move ends, frames are ignored this long so the image has settled.
    pub ptz_settle_ms: i64,
}

impl Default for TrackerConfig {
    fn default() -> Self {
        Self {
            assoc: AssocConfig::default(),
            lifecycle: LifecycleConfig::default(),
            kalman: KalmanConfig::default(),
            samples: SampleConfig::default(),
            ptz_settle_ms: 1_000,
        }
    }
}

/// The camera's pose, as Node reports it. The default is a camera without PTZ.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Pose {
    /// The head is moving.
    pub moving: bool,
    /// The preset the camera is on: `None` when off-preset or without PTZ.
    pub preset_id: Option<i64>,
    /// Node's pose counter for the camera, copied into every track that starts.
    pub epoch: u64,
}

/// A read-only view of a live track.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrackView<C> {
    /// Track id (the one events carry once it is confirmed).
    pub id: Uuid,
    /// Detector class.
    pub class: C,
    /// Tentative, confirmed or lost.
    pub state: TrackState,
    /// Whether it is stationary.
    pub stationary: bool,
    /// The box it was last detected in.
    pub bbox: BBox,
    /// First detection, UTC ms.
    pub start_ms: i64,
    /// Latest detection, UTC ms.
    pub last_seen_ms: i64,
}

/// Whether frames are processed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gate {
    Open,
    Moving,
    Settling { until_ms: i64 },
}

/// Tracks the objects of one camera. Feed it every processed frame, in time order, with
/// [`Self::update`]; tell it about pose, zone and filter changes; hand the events it
/// returns to the protocol.
#[derive(Debug)]
pub struct CameraTracker<C> {
    config: TrackerConfig,
    filters: FilterSettings<C>,
    zones: ZoneSet<C>,
    pose: Pose,
    gate: Gate,
    tracks: Vec<Track<C>>,
}

impl<C: Copy + Eq> CameraTracker<C> {
    /// A tracker with no tracks and no zones, at `pose`.
    pub fn new(config: TrackerConfig, filters: FilterSettings<C>, pose: Pose) -> Self {
        Self {
            config,
            filters,
            zones: ZoneSet::new(pose.preset_id),
            pose,
            gate: if pose.moving {
                Gate::Moving
            } else {
                Gate::Open
            },
            tracks: Vec::new(),
        }
    }

    /// Process the detections of the frame at `ts_ms` (UTC ms, from the frame clock). Returns
    /// nothing while PTZ gating ignores frames (see [`Self::accepts_frames`]).
    pub fn update(&mut self, ts_ms: i64, observations: &[Observation<C>]) -> Vec<TrackEvent<C>> {
        let mut events = Vec::new();
        if !self.accepts_frames(ts_ms) {
            return events;
        }
        self.gate = Gate::Open;
        self.expire(ts_ms, &mut events);
        for track in &mut self.tracks {
            track.predict(ts_ms, &self.config.kalman);
        }
        let admitted: Vec<Observation<C>> = observations
            .iter()
            .filter(|obs| admit(&self.filters, &self.zones, obs))
            .copied()
            .collect();
        let candidates: Vec<Candidate<C>> = self.tracks.iter().map(Track::candidate).collect();
        let assoc = associate(&self.config.assoc, &candidates, &admitted);
        let mut seen = vec![false; self.tracks.len()];
        for &(t, d) in &assoc.matches {
            self.tracks[t].hit(ts_ms, &admitted[d], &self.config, &self.zones);
            seen[t] = true;
        }
        for &t in &assoc.unmatched_tracks {
            self.tracks[t].miss();
        }
        for &d in &assoc.new_tracks {
            let obs = &admitted[d];
            if obs.score >= self.filters.get(obs.class).min_score {
                self.tracks
                    .push(Track::new(ts_ms, obs, self.pose, &self.config, &self.zones));
            }
        }
        let lifecycle = &self.config.lifecycle;
        for (t, track) in self.tracks.iter_mut().enumerate() {
            if track.ready_to_confirm(self.filters.get(track.class), lifecycle.min_hits) {
                track.confirm(&mut events);
            }
            track.drain(&mut events);
            let long = ts_ms - track.start_ms >= lifecycle.max_duration_ms;
            if long && track.state == TrackState::Confirmed && seen.get(t) == Some(&true) {
                track.split(&mut events);
            }
        }
        events
    }

    /// Whether a frame at `ts_ms` would be processed: false while the PTZ head moves and
    /// during the settle time after it stops, so the caller can skip inference.
    pub fn accepts_frames(&self, ts_ms: i64) -> bool {
        match self.gate {
            Gate::Open => true,
            Gate::Moving => false,
            Gate::Settling { until_ms } => ts_ms >= until_ms,
        }
    }

    /// The camera's pose changed (Node's `pose` message; `now_ms` is when it arrived). A
    /// move ends every track (`PtzMove`); when the head stops, frames are ignored for the
    /// settle time and the new preset's zones apply. An unchanged pose only updates the epoch.
    pub fn set_pose(&mut self, pose: Pose, now_ms: i64) -> Vec<TrackEvent<C>> {
        let moved = pose.moving || self.pose.moving || pose.preset_id != self.pose.preset_id;
        self.pose = pose;
        if !moved {
            return Vec::new();
        }
        let events = self.end_tracks(EndReason::PtzMove);
        self.zones.set_preset(pose.preset_id);
        self.gate = if pose.moving {
            Gate::Moving
        } else {
            Gate::Settling {
                until_ms: now_ms + self.config.ptz_settle_ms,
            }
        };
        events
    }

    /// Replace the camera's zones: the enabled, not deleted zones of every preset (only the
    /// current preset's apply). Tracks leave the zones that no longer apply to them.
    pub fn set_zones(&mut self, zones: Vec<Zone<C>>) -> Vec<TrackEvent<C>> {
        self.zones.replace(zones);
        let mut events = Vec::new();
        for track in &mut self.tracks {
            track.retain_zones(&self.zones);
            track.drain(&mut events);
        }
        events
    }

    /// Replace the detection filters; tracks already confirmed stay confirmed.
    pub fn set_filters(&mut self, filters: FilterSettings<C>) {
        self.filters = filters;
    }

    /// End every confirmed track with `reason` (paused, stream lost, disabled, shutdown) and
    /// forget the tentative ones.
    pub fn end_all(&mut self, reason: EndReason) -> Vec<TrackEvent<C>> {
        self.end_tracks(reason)
    }

    /// Whether a confirmed (or lost but not yet ended) track of `class` exists: the sampler's
    /// cue for the higher frame rate.
    pub fn has_confirmed(&self, class: C) -> bool {
        self.tracks
            .iter()
            .any(|t| t.class == class && t.state != TrackState::Tentative)
    }

    /// Every live track, tentative ones included.
    pub fn tracks(&self) -> impl Iterator<Item = TrackView<C>> {
        self.tracks.iter().map(Track::view)
    }

    /// The current pose.
    pub const fn pose(&self) -> Pose {
        self.pose
    }

    /// End lost tracks past their timeout and drop tentative ones past their window.
    fn expire(&mut self, ts_ms: i64, events: &mut Vec<TrackEvent<C>>) {
        let lifecycle = &self.config.lifecycle;
        self.tracks
            .retain_mut(|track| match track.expiry(ts_ms, lifecycle) {
                None => true,
                Some(Expiry::Drop) => false,
                Some(Expiry::End) => {
                    track.close(EndReason::Lost, events);
                    false
                }
            });
    }

    fn end_tracks(&mut self, reason: EndReason) -> Vec<TrackEvent<C>> {
        let mut events = Vec::new();
        for mut track in self.tracks.drain(..) {
            if track.state != TrackState::Tentative {
                track.close(reason, &mut events);
            }
        }
        events
    }
}
