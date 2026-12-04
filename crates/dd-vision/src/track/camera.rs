//! The per-camera tracker the daemon drives: PTZ gating, detection filters and the exclude
//! mask, `ByteTrack` association, the track lifecycle, zones and track events.
//!
//! PTZ: while the head moves no track survives and frames are ignored. Once it stops, frames
//! are ignored for `ptz_settle_ms` more, then tracking starts afresh with the zones of the
//! new preset; nothing is re-associated across a move.
//!
//! Sources (phase 2b): substream frames, main-stream tile passes and main-stream crops all
//! feed the one tracker, each with the [`View`] it saw, so a track is only missed by a
//! frame that could have detected it. Each source has its own frame clock: a frame more
//! than `stale_frame_ms` older than the newest one processed is dropped, a later one is
//! clamped to it, so time never runs backwards for the tracks.
//!
//! Association groups: detections match tracks of their own class only, unless both
//! classes are in one group (see [`CameraTracker::with_association_group`]; the daemon
//! groups dog and cat, which the detector confuses on small, distant animals). A grouped
//! track's class is the score-weighted vote of its detections, so it may change while the
//! track lives: `Started` carries the class at confirmation, `ClassChanged` each later
//! change, `Ended` the final one. Substream detections under [`SUB_MIN_VISIBLE_H`] (where
//! the substream detector is unreliable) only vote while the track has no other detection.
//! Before association, overlapping boxes of different classes of one group (the detector
//! boxing one animal as both) are reduced to the higher-scored one; the others still vote
//! for the class of the track it feeds.

use uuid::Uuid;

use super::bytetrack::{AssocConfig, Candidate, associate};
use super::events::{EndReason, SampleConfig, TrackEvent};
use super::filters::{FilterSettings, admit};
use super::geometry::BBox;
use super::kalman::KalmanConfig;
use super::lifecycle::{Expiry, LifecycleConfig, Track, TrackState};
use super::static_mask::{StaticMask, StaticMaskConfig};
use super::zones::{Zone, ZoneSet};
use super::{Observation, Source};

/// The smallest box height the substream detector finds (RF-DETR N on the 384 substream
/// input fails abruptly below 16-20 % of the frame height): a substream frame does not miss
/// smaller tracks, and a track never seen bigger is main-only.
pub const SUB_MIN_VISIBLE_H: f64 = 0.18;

/// The largest box height a tile pass keeps (the substream owns larger objects): a tile
/// pass does not miss larger tracks.
pub const TILE_MAX_H: f64 = 0.45;

/// The band (normalised to the crop) along a crop edge inside the frame where the crop
/// planner drops detections as cut by the crop (`CropConfig::edge_margin`'s default): a crop
/// only misses a track whose predicted box lies inside the crop clear of that band.
pub const CROP_EDGE_MARGIN: f64 = 0.02;

/// Two boxes of different classes of one association group with at least this `IoU` are one
/// animal (see [`CameraTracker::with_association_group`]).
pub const GROUP_NMS_IOU: f64 = 0.5;

/// Two boxes of different classes of one association group where at least this share of
/// the smaller lies inside the larger are one animal.
pub const GROUP_NMS_CONTAINMENT: f64 = 0.9;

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
    /// A frame this much older than the newest one processed is dropped.
    pub stale_frame_ms: i64,
    /// The static mask over main-stream detections.
    pub static_mask: StaticMaskConfig,
}

impl Default for TrackerConfig {
    fn default() -> Self {
        Self {
            assoc: AssocConfig::default(),
            lifecycle: LifecycleConfig::default(),
            kalman: KalmanConfig::default(),
            samples: SampleConfig::default(),
            ptz_settle_ms: 1_000,
            stale_frame_ms: 300,
            static_mask: StaticMaskConfig::default(),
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
    /// Detector class (for a grouped class, the current vote).
    pub class: C,
    /// Tentative, confirmed or lost.
    pub state: TrackState,
    /// Whether it is stationary.
    pub stationary: bool,
    /// The box it was last detected in.
    pub bbox: BBox,
    /// The Kalman estimate at the latest processed frame.
    pub predicted: BBox,
    /// First detection, UTC ms.
    pub start_ms: i64,
    /// Latest detection, UTC ms.
    pub last_seen_ms: i64,
}

/// What the detections of one frame could have seen. A track the frame did not detect is
/// missed (lost) only when the view could have detected it: its predicted centre inside
/// `region` (its whole predicted box, for a crop) and its height (the box it was last
/// detected in) within `[miss_min_h, miss_max_h]`. Otherwise it is left alone.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct View {
    /// The part of the frame searched; `None` is the whole frame, tracks predicted off it
    /// included.
    pub region: Option<BBox>,
    /// Tracks smaller than this are not missed.
    pub miss_min_h: f64,
    /// Tracks larger than this are not missed.
    pub miss_max_h: f64,
    /// Where the detections come from.
    pub source: Source,
    /// A track is only missed when its whole predicted box (clipped to the frame) lies in
    /// `region`, clear of [`CROP_EDGE_MARGIN`] along the region's edges inside the frame: a
    /// crop drops the boxes it cuts, so it cannot see an object it does not fully contain.
    pub contain: bool,
}

impl View {
    /// The whole frame, every size: the phase 2 behaviour.
    pub const fn full(source: Source) -> Self {
        Self {
            region: None,
            miss_min_h: 0.0,
            miss_max_h: f64::INFINITY,
            source,
            contain: false,
        }
    }

    /// A substream frame: it cannot see tracks under [`SUB_MIN_VISIBLE_H`].
    pub const fn sub() -> Self {
        Self {
            miss_min_h: SUB_MIN_VISIBLE_H,
            ..Self::full(Source::Sub)
        }
    }

    /// A merged main-stream tile pass: it drops boxes over [`TILE_MAX_H`].
    pub const fn tile() -> Self {
        Self {
            miss_max_h: TILE_MAX_H,
            ..Self::full(Source::Tile)
        }
    }

    /// A main-stream crop of `region` (normalised to the full frame): it drops the boxes it
    /// cuts, so it misses only tracks that fit inside it.
    pub const fn crop(region: BBox) -> Self {
        Self {
            region: Some(region),
            miss_max_h: region.h * (1.0 - 2.0 * CROP_EDGE_MARGIN),
            contain: true,
            ..Self::full(Source::Crop)
        }
    }

    /// Whether the view could have detected a track predicted at `predicted`, last seen
    /// `h` high.
    fn covers(&self, predicted: BBox, h: f64) -> bool {
        let center = predicted.center();
        let inside = self.region.is_none_or(|r| {
            if self.contain {
                contains(r, predicted)
            } else {
                (r.x..=r.x + r.w).contains(&center.x) && (r.y..=r.y + r.h).contains(&center.y)
            }
        });
        inside && (self.miss_min_h..=self.miss_max_h).contains(&h)
    }
}

/// Whether `b`, clipped to the frame, lies inside `region` clear of [`CROP_EDGE_MARGIN`]
/// along each edge of `region` that is inside the frame.
fn contains(region: BBox, b: BBox) -> bool {
    // Regions come from pixel rectangles: an edge this close to the frame's is on it.
    const EPS: f64 = 1e-6;
    let (mx, my) = (CROP_EDGE_MARGIN * region.w, CROP_EDGE_MARGIN * region.h);
    let (r0, r1) = (region.x, region.x + region.w);
    let (t0, t1) = (region.y, region.y + region.h);
    let lo = |edge: f64, m: f64| if edge <= EPS { 0.0 } else { edge + m };
    let hi = |edge: f64, m: f64| if edge >= 1.0 - EPS { 1.0 } else { edge - m };
    let (bx0, bx1) = (b.x.max(0.0), (b.x + b.w).min(1.0));
    let (by0, by1) = (b.y.max(0.0), (b.y + b.h).min(1.0));
    bx0 >= lo(r0, mx) && bx1 <= hi(r1, mx) && by0 >= lo(t0, my) && by1 <= hi(t1, my)
}

/// What association compares: a class's group, or the class itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AssocKey<C> {
    Group(usize),
    Class(C),
}

/// Whether frames are processed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gate {
    Open,
    Moving,
    Settling { until_ms: i64 },
}

/// Tracks the objects of one camera. Feed it every processed frame with [`Self::update`]
/// (substream only) or [`Self::update_view`]; tell it about pose, zone and filter changes;
/// hand the events it returns to the protocol.
#[derive(Debug)]
pub struct CameraTracker<C> {
    config: TrackerConfig,
    filters: FilterSettings<C>,
    zones: ZoneSet<C>,
    pose: Pose,
    gate: Gate,
    tracks: Vec<Track<C>>,
    static_mask: StaticMask,
    /// The newest frame time processed, while tracks may exist.
    last_ts_ms: Option<i64>,
    stale_frames: u64,
    /// Classes whose detections and tracks associate with each other.
    groups: Vec<Vec<C>>,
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
            static_mask: StaticMask::default(),
            last_ts_ms: None,
            stale_frames: 0,
            groups: Vec::new(),
        }
    }

    /// This tracker with `classes` as one association group: a detection of any of them
    /// may continue a track of any other, and the track's class is the score-weighted vote
    /// of its detections. A class belongs to the first group that names it.
    #[must_use]
    pub fn with_association_group(mut self, classes: &[C]) -> Self {
        self.groups.push(classes.to_vec());
        self
    }

    fn assoc_key(&self, class: C) -> AssocKey<C> {
        self.groups
            .iter()
            .position(|g| g.contains(&class))
            .map_or(AssocKey::Class(class), AssocKey::Group)
    }

    /// Process the detections of the whole-frame substream frame at `ts_ms`: the phase 2
    /// behaviour, [`Self::update_view`] with [`View::full`] of [`Source::Sub`].
    pub fn update(&mut self, ts_ms: i64, observations: &[Observation<C>]) -> Vec<TrackEvent<C>> {
        self.update_view(ts_ms, observations, View::full(Source::Sub))
    }

    /// Process the detections (normalised to the full frame) of a frame at `ts_ms` (UTC ms,
    /// from its source's frame clock) that saw `view`. Returns nothing while PTZ gating
    /// ignores frames (see [`Self::accepts_frames`]) or for a stale frame (see
    /// [`Self::drop_stale`]); a frame older than the newest one processed is taken at that
    /// newest time.
    pub fn update_view(
        &mut self,
        ts_ms: i64,
        observations: &[Observation<C>],
        view: View,
    ) -> Vec<TrackEvent<C>> {
        let mut events = Vec::new();
        if !self.accepts_frames(ts_ms) || self.drop_stale(ts_ms) {
            return events;
        }
        let ts_ms = self.last_ts_ms.map_or(ts_ms, |last| ts_ms.max(last));
        self.last_ts_ms = Some(ts_ms);
        self.gate = Gate::Open;
        self.static_mask.expire(ts_ms, &self.config.static_mask);
        self.expire(ts_ms, &mut events);
        for track in &mut self.tracks {
            track.predict(ts_ms, &self.config.kalman);
        }
        let admitted: Vec<Observation<C>> = observations
            .iter()
            .filter(|obs| admit(&self.filters, &self.zones, obs))
            .copied()
            .collect();
        let (admitted, absorbed) = self.suppress_group_duplicates(admitted);
        // The static mask only keeps main-stream detections from starting or feeding
        // tentative tracks: a confirmed track (a dog that walks onto a masked spot and lies
        // down) keeps every detection.
        let masked: Vec<bool> = admitted
            .iter()
            .map(|obs| {
                view.source.is_main() && self.static_mask.masks(obs.bbox, &self.config.static_mask)
            })
            .collect();
        let candidates: Vec<Candidate<AssocKey<C>>> = self
            .tracks
            .iter()
            .map(|track| {
                let c = track.candidate();
                Candidate {
                    class: self.assoc_key(c.class),
                    role: c.role,
                    predicted: c.predicted,
                    last_seen: c.last_seen,
                }
            })
            .collect();
        let keyed: Vec<Observation<AssocKey<C>>> = admitted
            .iter()
            .map(|obs| Observation {
                class: self.assoc_key(obs.class),
                bbox: obs.bbox,
                score: obs.score,
            })
            .collect();
        let assoc = associate(&self.config.assoc, &candidates, &keyed);
        let mut seen = vec![false; self.tracks.len()];
        let mut unmatched = assoc.unmatched_tracks;
        for &(t, d) in &assoc.matches {
            if masked[d] && self.tracks[t].state == TrackState::Tentative {
                unmatched.push(t);
                continue;
            }
            self.tracks[t].hit(ts_ms, &admitted[d], view.source, &self.config, &self.zones);
            for obs in &absorbed[d] {
                self.tracks[t].vote(obs, view.source);
            }
            seen[t] = true;
        }
        for &t in &unmatched {
            let track = &mut self.tracks[t];
            if view.covers(track.candidate().predicted, track.last_bbox().h) {
                track.miss();
            }
        }
        for &d in &assoc.new_tracks {
            let obs = &admitted[d];
            if !masked[d] && obs.score >= self.filters.get(obs.class).min_score {
                let mut track = Track::new(
                    ts_ms,
                    obs,
                    view.source,
                    self.pose,
                    &self.config,
                    &self.zones,
                );
                for other in &absorbed[d] {
                    track.vote(other, view.source);
                }
                self.tracks.push(track);
            }
        }
        let lifecycle = &self.config.lifecycle;
        for (t, track) in self.tracks.iter_mut().enumerate() {
            if track.ready_to_confirm(self.filters.get(track.class), lifecycle.min_hits) {
                if track.awaits_motion() {
                    track.hold();
                } else {
                    track.confirm(&mut events);
                }
            }
            track.drain(&mut events);
            let long = ts_ms - track.start_ms >= lifecycle.max_duration_ms;
            if long && track.state == TrackState::Confirmed && seen.get(t) == Some(&true) {
                track.split(&mut events);
            }
        }
        events
    }

    /// Cross-class NMS within association groups: the detector may box one animal as both
    /// dog and cat, and both boxes would otherwise reach association (a duplicate track, or
    /// a first class decided by detection order). Of two boxes of different classes of one
    /// group that overlap ([`GROUP_NMS_IOU`] or [`GROUP_NMS_CONTAINMENT`]), the lower-scored
    /// one is dropped and returned with the box it was absorbed into, so its score still
    /// votes for the class of the track that box feeds. Keeps the detections' order.
    fn suppress_group_duplicates(
        &self,
        observations: Vec<Observation<C>>,
    ) -> (Vec<Observation<C>>, Vec<Vec<Observation<C>>>) {
        if self.groups.is_empty() {
            let absorbed = vec![Vec::new(); observations.len()];
            return (observations, absorbed);
        }
        let keys: Vec<AssocKey<C>> = observations
            .iter()
            .map(|obs| self.assoc_key(obs.class))
            .collect();
        let mut order: Vec<usize> = (0..observations.len()).collect();
        order.sort_by(|&a, &b| observations[b].score.total_cmp(&observations[a].score));
        // (index of a kept detection, the detections absorbed into it)
        let mut kept: Vec<(usize, Vec<Observation<C>>)> = Vec::new();
        for i in order {
            let obs = observations[i];
            let into = if matches!(keys[i], AssocKey::Group(_)) {
                kept.iter().position(|&(k, _)| {
                    let winner = observations[k];
                    keys[k] == keys[i]
                        && winner.class != obs.class
                        && (winner.bbox.iou(obs.bbox) >= GROUP_NMS_IOU
                            || winner.bbox.containment(obs.bbox) >= GROUP_NMS_CONTAINMENT)
                })
            } else {
                None
            };
            match into {
                Some(j) => kept[j].1.push(obs),
                None => kept.push((i, Vec::new())),
            }
        }
        kept.sort_by_key(|&(i, _)| i);
        kept.into_iter()
            .map(|(i, absorbed)| (observations[i], absorbed))
            .unzip()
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

    /// Whether a frame at `ts_ms` is stale: more than `stale_frame_ms` older than the newest
    /// frame processed (another source's clock is ahead). A stale frame is counted (see
    /// [`Self::stale_frames`]), so call this once per frame, before inference, to skip it.
    pub fn drop_stale(&mut self, ts_ms: i64) -> bool {
        let stale = self
            .last_ts_ms
            .is_some_and(|last| ts_ms < last - self.config.stale_frame_ms);
        if stale {
            self.stale_frames += 1;
        }
        stale
    }

    /// Stale frames dropped so far.
    pub const fn stale_frames(&self) -> u64 {
        self.stale_frames
    }

    /// Spots the static mask holds now.
    pub fn static_masked(&self) -> usize {
        self.static_mask.len()
    }

    /// The camera's pose changed (Node's `pose` message; `now_ms` is when it arrived). A
    /// move ends every track (`PtzMove`) and clears the static mask; when the head stops,
    /// frames are ignored for the settle time and the new preset's zones apply. An
    /// unchanged pose only updates the epoch.
    pub fn set_pose(&mut self, pose: Pose, now_ms: i64) -> Vec<TrackEvent<C>> {
        let moved = pose.moving || self.pose.moving || pose.preset_id != self.pose.preset_id;
        self.pose = pose;
        if !moved {
            return Vec::new();
        }
        let events = self.end_tracks(EndReason::PtzMove);
        self.static_mask.clear();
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

    /// A pose report from Node's live `pose` stream. Every real move reaches the daemon as a
    /// `moving` pose first, so a report that is stationary like the current pose but names
    /// another preset is knowledge, not a move: Node learns the startup preset from the PTZ
    /// pose log a few seconds after launch (task #109, the spurious `ptz_move` ends at every
    /// start). Then the new preset's zones apply, tracks keep running and leave the zones that
    /// no longer apply, and frames are not gated. Any other report is [`Self::set_pose`].
    pub fn report_pose(&mut self, pose: Pose, now_ms: i64) -> Vec<TrackEvent<C>> {
        if pose.moving || self.pose.moving || pose.preset_id == self.pose.preset_id {
            return self.set_pose(pose, now_ms);
        }
        self.pose = pose;
        self.zones.set_preset(pose.preset_id);
        let mut events = Vec::new();
        for track in &mut self.tracks {
            track.retain_zones(&self.zones);
            track.drain(&mut events);
        }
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

    /// End lost tracks past their timeout and drop tentative ones past their window. A
    /// main-only track dropped after the static hold without moving masks its spot; any
    /// other main-only drop counts towards masking it.
    fn expire(&mut self, ts_ms: i64, events: &mut Vec<TrackEvent<C>>) {
        let lifecycle = &self.config.lifecycle;
        let mask_config = &self.config.static_mask;
        let mask = &mut self.static_mask;
        self.tracks
            .retain_mut(|track| match track.expiry(ts_ms, lifecycle) {
                None => true,
                Some(Expiry::Drop) => {
                    if track.is_static() {
                        mask.add(ts_ms, track.last_bbox(), mask_config);
                    } else if track.is_main_only() {
                        mask.note_drop(ts_ms, track.last_bbox(), mask_config);
                    }
                    false
                }
                Some(Expiry::End) => {
                    track.close(EndReason::Lost, events);
                    false
                }
            });
    }

    fn end_tracks(&mut self, reason: EndReason) -> Vec<TrackEvent<C>> {
        // No track left to keep in time order: a new source clock may start anywhere.
        self.last_ts_ms = None;
        let mut events = Vec::new();
        for mut track in self.tracks.drain(..) {
            if track.state != TrackState::Tentative {
                track.close(reason, &mut events);
            }
        }
        events
    }
}
