//! Scheduling of the main stream small-dog passes (phase 2b).
//!
//! The sub stream (384x384) cannot see a dog under about 18% of the frame height. Each camera's
//! main stream, decoded to the [`MAIN_CANVAS`], is searched two ways:
//! - a tile pass: the canvas cut into 2x2 overlapping tiles, each resized to the detector input,
//!   at `tileFps`, to discover small objects;
//! - follow crops: a square around each small dog track, at `cropFps` while one exists, so a
//!   small dog confirms and keeps being seen.
//!
//! [`SmallDog`] holds a camera's schedule (when the next tile pass is due, which tracks are crop
//! targets); [`Passes`] holds the shared tiling state and runs the detector over tiles and crops;
//! [`Governor`] sheds tile passes, then crops, while the single pipeline thread is busy, so the
//! sub stream keeps its rate. The pipeline thread does the rest (tracker updates, events).

use std::time::{Duration, Instant};

use dd_vision::classes::ObjectClass;
use dd_vision::detector::{self, Detection, Detector, Rgb24Frame};
use dd_vision::tiling::{
    CropPlanner, MAIN_CANVAS, MergeConfig, Rect, Resampler, TileGrid, merge_tiles,
};
use dd_vision::track::{BBox, TrackState, TrackView};
use uuid::Uuid;

/// A dog track lower than this (normalised to the frame height) becomes a crop target.
pub const CROP_ENTER_H: f64 = 0.22;
/// A crop target this high or higher stops being one (the sub stream sees it).
pub const CROP_EXIT_H: f64 = 0.24;
/// Empty crops in a row after which a target is parked until another pass sees it again.
pub const EMPTY_CROPS_TO_PARK: u32 = 5;
/// A target stationary this long is cropped at the tile rate only.
pub const SLOW_AFTER_MS: i64 = 30_000;
/// A main frame up to this early still counts as due (half the 5 fps decode interval), so frame
/// time jitter does not skip a whole tile period.
pub const DUE_SLACK_MS: i64 = 100;
/// Busy ratio over which tile passes are skipped.
pub const TILE_SKIP_BUSY: f64 = 0.75;
/// Busy ratio over which crops are skipped too.
pub const CROP_SKIP_BUSY: f64 = 0.9;
/// Time constant of the busy ratio's moving average.
pub const BUSY_TAU: Duration = Duration::from_secs(2);
/// Shortest interval folded into the busy ratio (shorter ones accumulate).
const BUSY_MIN_SPAN: Duration = Duration::from_millis(50);

/// The pipeline thread's busy ratio (time analysing frames / wall time), as an exponential
/// moving average with time constant [`BUSY_TAU`].
#[derive(Debug, Clone)]
pub struct Governor {
    ratio: f64,
    busy: Duration,
    since: Option<Instant>,
}

impl Default for Governor {
    fn default() -> Self {
        Self::new()
    }
}

impl Governor {
    pub const fn new() -> Self {
        Self {
            ratio: 0.0,
            busy: Duration::ZERO,
            since: None,
        }
    }

    /// Adds time spent analysing frames.
    pub fn add_busy(&mut self, busy: Duration) {
        self.busy += busy;
    }

    /// Folds the busy time since the last fold into the ratio (at most every
    /// [`BUSY_MIN_SPAN`]).
    pub fn update(&mut self, now: Instant) {
        let Some(since) = self.since else {
            self.since = Some(now);
            self.busy = Duration::ZERO;
            return;
        };
        let span = now.saturating_duration_since(since);
        if span < BUSY_MIN_SPAN {
            return;
        }
        let sample = (self.busy.as_secs_f64() / span.as_secs_f64()).min(1.0);
        let alpha = 1.0 - (-span.as_secs_f64() / BUSY_TAU.as_secs_f64()).exp();
        self.ratio += alpha * (sample - self.ratio);
        self.busy = Duration::ZERO;
        self.since = Some(now);
    }

    pub const fn ratio(&self) -> f64 {
        self.ratio
    }

    pub fn allows_tiles(&self) -> bool {
        self.ratio <= TILE_SKIP_BUSY
    }

    pub fn allows_crops(&self) -> bool {
        self.ratio <= CROP_SKIP_BUSY
    }
}

/// A small dog track followed by crops.
#[derive(Debug, Clone, PartialEq)]
struct Target {
    id: Uuid,
    /// The track's Kalman box at the latest refresh: where to crop.
    bbox: BBox,
    confirmed: bool,
    last_seen_ms: i64,
    /// Empty crops in a row.
    empty: u32,
    /// Parked after [`EMPTY_CROPS_TO_PARK`] empty crops: the track's `last_seen_ms` then. It is
    /// cropped again once something sees it later.
    parked_at: Option<i64>,
    stationary_since: Option<i64>,
    /// When a slow (long stationary) target may be cropped again.
    next_crop_ms: i64,
}

impl Target {
    fn slow(&self, ts_ms: i64) -> bool {
        self.stationary_since
            .is_some_and(|s| ts_ms - s > SLOW_AFTER_MS)
    }
}

/// What one main frame should run.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MainPlan {
    /// A tile pass is due (the governor may still skip it).
    pub tile: bool,
    /// The targets to crop, highest priority first: track id and its Kalman box.
    pub crops: Vec<(Uuid, BBox)>,
}

/// One camera's main stream schedule.
#[derive(Debug, Clone, Default)]
pub struct SmallDog {
    /// The frame time of the latest plan.
    planned_ms: i64,
    next_tile_ms: Option<i64>,
    targets: Vec<Target>,
}

impl SmallDog {
    /// Forgets the schedule and every target (main ingest stopped).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Plans the main frame at `ts_ms`: [`Self::refresh`], then whether a tile pass is due and
    /// which targets to crop. `tile_period_ms` is `1000 / tileFps`.
    pub fn plan<C: Copy>(
        &mut self,
        ts_ms: i64,
        tracks: impl Iterator<Item = TrackView<C>>,
        is_dog: impl Fn(C) -> bool,
        tile_period_ms: i64,
    ) -> MainPlan {
        self.refresh(ts_ms, tracks, is_dog);
        let tile = self.next_tile_ms.is_none_or(|next| ts_ms >= next);
        if tile {
            self.next_tile_ms = Some(ts_ms + tile_period_ms - DUE_SLACK_MS);
        }
        // Confirmed (and lost) tracks first, then the most recently seen.
        let mut order: Vec<usize> = (0..self.targets.len()).collect();
        order.sort_by_key(|&i| {
            let t = &self.targets[i];
            (!t.confirmed, std::cmp::Reverse(t.last_seen_ms))
        });
        let mut crops = Vec::new();
        for i in order {
            let t = &mut self.targets[i];
            if t.parked_at.is_some() {
                continue;
            }
            if t.slow(ts_ms) {
                if ts_ms < t.next_crop_ms {
                    continue;
                }
                t.next_crop_ms = ts_ms + tile_period_ms - DUE_SLACK_MS;
            }
            crops.push((t.id, t.bbox));
        }
        MainPlan { tile, crops }
    }

    /// Updates the targets from the camera's live `tracks` at `ts_ms`: the tracks of a class
    /// `is_dog` accepts, lower than [`CROP_ENTER_H`] to become a target and than
    /// [`CROP_EXIT_H`] to stay one. Also call it after the tracker took a frame, so a track
    /// found by that frame turns the crop rate on at once.
    pub fn refresh<C: Copy>(
        &mut self,
        ts_ms: i64,
        tracks: impl Iterator<Item = TrackView<C>>,
        is_dog: impl Fn(C) -> bool,
    ) {
        self.planned_ms = ts_ms;
        let mut kept = Vec::with_capacity(self.targets.len());
        for view in tracks.filter(|t| is_dog(t.class)) {
            let known = self.targets.iter().position(|t| t.id == view.id);
            let limit = if known.is_some() {
                CROP_EXIT_H
            } else {
                CROP_ENTER_H
            };
            if view.bbox.h >= limit {
                continue;
            }
            let mut target = known.map_or_else(
                || Target {
                    id: view.id,
                    bbox: view.predicted,
                    confirmed: false,
                    last_seen_ms: view.last_seen_ms,
                    empty: 0,
                    parked_at: None,
                    stationary_since: None,
                    next_crop_ms: ts_ms,
                },
                |i| self.targets[i].clone(),
            );
            target.bbox = view.predicted;
            target.confirmed = view.state != TrackState::Tentative;
            target.last_seen_ms = view.last_seen_ms;
            if target
                .parked_at
                .is_some_and(|seen| view.last_seen_ms > seen)
            {
                target.parked_at = None;
                target.empty = 0;
            }
            target.stationary_since = if view.stationary {
                target.stationary_since.or(Some(ts_ms))
            } else {
                None
            };
            kept.push(target);
        }
        self.targets = kept;
    }

    /// The outcome of a crop over `ids`: whether it found anything. Targets with
    /// [`EMPTY_CROPS_TO_PARK`] empty crops in a row are parked.
    pub fn crop_result(&mut self, ids: &[Uuid], found: bool) {
        for t in self.targets.iter_mut().filter(|t| ids.contains(&t.id)) {
            if found {
                t.empty = 0;
            } else {
                t.empty += 1;
                if t.empty >= EMPTY_CROPS_TO_PARK {
                    t.parked_at = Some(t.last_seen_ms);
                }
            }
        }
    }

    /// Whether a target wants the crop rate (not parked, not long stationary): the main
    /// sampler's active cue, as of the latest [`Self::refresh`].
    pub fn wants_crop_rate(&self) -> bool {
        self.targets
            .iter()
            .any(|t| t.parked_at.is_none() && !t.slow(self.planned_ms))
    }
}

/// Why a tile or crop could not be analysed.
#[derive(Debug, thiserror::Error)]
pub enum PassError {
    #[error(transparent)]
    Tiling(#[from] dd_vision::tiling::TilingError),
    #[error(transparent)]
    Detect(#[from] detector::DetectError),
}

/// The tiling state shared by every camera: the tile grid, the crop planner, the resampler and
/// its buffer.
#[derive(Debug)]
pub struct Passes {
    pub grid: TileGrid,
    pub planner: CropPlanner,
    resampler: Resampler,
    buf: Vec<u8>,
}

impl Default for Passes {
    fn default() -> Self {
        Self::new()
    }
}

impl Passes {
    pub fn new() -> Self {
        Self {
            grid: TileGrid::main(),
            planner: CropPlanner::main(),
            resampler: Resampler::new(),
            buf: Vec::new(),
        }
    }

    /// The canvas size tiles and crops are cut from.
    pub const fn canvas(&self) -> (u32, u32) {
        MAIN_CANVAS
    }

    /// Detections in `rect` of `canvas`, normalised to `rect`.
    pub fn detect_rect(
        &mut self,
        detector: &mut dyn Detector,
        canvas: &Rgb24Frame<'_>,
        rect: Rect,
    ) -> Result<Vec<Detection>, PassError> {
        let input = detector.input_size();
        self.resampler
            .crop_resize(canvas, rect, input, &mut self.buf)?;
        let frame = Rgb24Frame::new(input.0, input.1, &self.buf)?;
        Ok(detector.detect(&frame)?)
    }

    /// A tile pass over `canvas`: the merged detections of `classes`, normalised to the full
    /// frame. Each tile is filtered before the (class-agnostic) merge, so a box of a disabled
    /// class cannot suppress an overlapping one of an enabled class.
    pub fn tile_pass(
        &mut self,
        detector: &mut dyn Detector,
        canvas: &Rgb24Frame<'_>,
        classes: &[ObjectClass],
    ) -> Result<Vec<Detection>, PassError> {
        let tiles = self.grid.tiles().to_vec();
        let mut per_tile = Vec::with_capacity(tiles.len());
        for rect in tiles {
            let mut detections = self.detect_rect(detector, canvas, rect)?;
            detections.retain(|d| classes.contains(&d.class));
            per_tile.push(detections);
        }
        Ok(merge_tiles(&self.grid, &per_tile, &MergeConfig::default()))
    }
}

/// A tracker box as the tiling crate's (`f32`) box.
#[allow(clippy::cast_possible_truncation)]
pub fn to_detector_box(b: BBox) -> detector::BBox {
    detector::BBox::new(b.x as f32, b.y as f32, b.w as f32, b.h as f32)
}

/// A tiling crate box as a tracker box.
pub fn to_track_box(b: detector::BBox) -> BBox {
    BBox::new(b.x.into(), b.y.into(), b.w.into(), b.h.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(id: Uuid, h: f64, state: TrackState, stationary: bool, seen: i64) -> TrackView<u8> {
        let bbox = BBox::new(0.4, 0.4, h / 2.0, h);
        TrackView {
            id,
            class: 0,
            state,
            stationary,
            bbox,
            predicted: bbox,
            start_ms: 0,
            last_seen_ms: seen,
        }
    }

    #[test]
    fn tiles_are_due_once_per_period_with_slack() {
        let mut s = SmallDog::default();
        let none = std::iter::empty::<TrackView<u8>>;
        assert!(s.plan(1_000, none(), |_| true, 1_000).tile);
        assert!(!s.plan(1_200, none(), |_| true, 1_000).tile);
        // 50 ms early still counts.
        assert!(s.plan(1_950, none(), |_| true, 1_000).tile);
        assert!(!s.plan(2_000, none(), |_| true, 1_000).tile);
    }

    #[test]
    fn small_dogs_are_targets_with_hysteresis() {
        let mut s = SmallDog::default();
        let a = Uuid::now_v7();
        let p = s.plan(
            0,
            [view(a, 0.23, TrackState::Tentative, false, 0)].into_iter(),
            |_| true,
            1_000,
        );
        assert_eq!(p.crops.len(), 0, "0.23 is not small enough to start");
        let p = s.plan(
            200,
            [view(a, 0.10, TrackState::Tentative, false, 200)].into_iter(),
            |_| true,
            1_000,
        );
        assert_eq!(p.crops.len(), 1);
        assert!(s.wants_crop_rate());
        let p = s.plan(
            400,
            [view(a, 0.23, TrackState::Confirmed, false, 400)].into_iter(),
            |_| true,
            1_000,
        );
        assert_eq!(p.crops.len(), 1, "kept until 0.24");
        let p = s.plan(
            600,
            [view(a, 0.24, TrackState::Confirmed, false, 600)].into_iter(),
            |_| true,
            1_000,
        );
        assert_eq!(p.crops.len(), 0);
        assert!(!s.wants_crop_rate());
        // Not a dog: never a target.
        let p = s.plan(
            800,
            [view(a, 0.1, TrackState::Confirmed, false, 800)].into_iter(),
            |_| false,
            1_000,
        );
        assert_eq!(p.crops.len(), 0);
    }

    #[test]
    fn confirmed_targets_come_first() {
        let mut s = SmallDog::default();
        let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
        let tracks = [
            view(a, 0.1, TrackState::Tentative, false, 100),
            view(b, 0.1, TrackState::Confirmed, false, 50),
        ];
        let p = s.plan(100, tracks.into_iter(), |_| true, 1_000);
        assert_eq!(p.crops.iter().map(|c| c.0).collect::<Vec<_>>(), vec![b, a]);
    }

    #[test]
    fn five_empty_crops_park_a_target_until_it_is_seen_again() {
        let mut s = SmallDog::default();
        let a = Uuid::now_v7();
        for k in 0..5 {
            let p = s.plan(
                k * 200,
                [view(a, 0.1, TrackState::Confirmed, false, 0)].into_iter(),
                |_| true,
                1_000,
            );
            assert_eq!(p.crops.len(), 1);
            s.crop_result(&[a], false);
        }
        let p = s.plan(
            1_000,
            [view(a, 0.1, TrackState::Confirmed, false, 0)].into_iter(),
            |_| true,
            1_000,
        );
        assert_eq!(p.crops.len(), 0, "parked");
        assert!(!s.wants_crop_rate());
        // A tile pass sees it again.
        let p = s.plan(
            1_200,
            [view(a, 0.1, TrackState::Confirmed, false, 1_100)].into_iter(),
            |_| true,
            1_000,
        );
        assert_eq!(p.crops.len(), 1);
    }

    #[test]
    fn long_stationary_targets_are_cropped_at_the_tile_rate() {
        let mut s = SmallDog::default();
        let a = Uuid::now_v7();
        let mut crops = 0;
        let mut ts = 0;
        while ts <= 40_000 {
            let p = s.plan(
                ts,
                [view(a, 0.1, TrackState::Confirmed, true, ts)].into_iter(),
                |_| true,
                1_000,
            );
            if ts > 31_000 {
                crops += p.crops.len();
            }
            ts += 200;
        }
        // 31.2 s .. 40 s at 1 per second, not 5.
        assert!((8..=10).contains(&crops), "{crops}");
        assert!(!s.wants_crop_rate());
    }

    #[test]
    fn tile_detections_of_disabled_classes_cannot_suppress_enabled_ones() {
        use dd_vision::fake::FakeDetector;
        // The confusion of RF-DETR N on a small dog: cat over dog on the same box, every tile.
        let b = detector::BBox::new(0.4, 0.4, 0.1, 0.1);
        let mut fake = FakeDetector::looping(vec![vec![
            Detection::new(ObjectClass::Cat, 0.55, b),
            Detection::new(ObjectClass::Dog, 0.40, b),
        ]]);
        let (w, h) = MAIN_CANVAS;
        let data = vec![0u8; (w * h * 3) as usize];
        let canvas = Rgb24Frame::new(w, h, &data).unwrap();
        let mut passes = Passes::new();

        let dogs = passes
            .tile_pass(&mut fake, &canvas, &[ObjectClass::Dog])
            .unwrap();
        assert_ne!(dogs.len(), 0);
        assert!(dogs.iter().all(|d| d.class == ObjectClass::Dog), "{dogs:?}");

        // Both enabled: the class-agnostic merge keeps the higher score, as before.
        let both = passes
            .tile_pass(&mut fake, &canvas, &ObjectClass::SMALL_ANIMALS)
            .unwrap();
        assert!(both.iter().all(|d| d.class == ObjectClass::Cat), "{both:?}");
    }

    #[test]
    fn the_governor_follows_the_busy_ratio() {
        let mut g = Governor::new();
        let t0 = Instant::now();
        g.update(t0);
        let mut t = t0;
        for _ in 0..100 {
            t += Duration::from_millis(100);
            g.add_busy(Duration::from_millis(85));
            g.update(t);
        }
        assert!((g.ratio() - 0.85).abs() < 0.01, "{}", g.ratio());
        assert!(!g.allows_tiles());
        assert!(g.allows_crops());
        for _ in 0..100 {
            t += Duration::from_millis(100);
            g.add_busy(Duration::from_millis(20));
            g.update(t);
        }
        assert!(g.allows_tiles());
    }
}
