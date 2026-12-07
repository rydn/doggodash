//! Frame-difference motion detection on the analysed sub stream frames, for retention tiers.
//!
//! Each frame is downscaled to a [`MotionConfig::grid`] square of grey values (area average) and
//! compared with an exponentially weighted background (`alpha` per frame). A cell changed when
//! it differs from the background by more than `pixel_threshold`; a 3x3 erosion removes isolated
//! cells (noise, compression artefacts), and the frame has motion when the surviving fraction is
//! above `min_fraction`. A global brightness jump (the camera switching to or from IR) resets the
//! background instead of reporting motion. The caller skips frames while a PTZ camera moves and
//! calls [`MotionDetector::reset`] when the view changes.
//!
//! [`MotionBuckets`] folds the per-frame results into aligned buckets and returns only buckets
//! with motion, as [`MotionSpan`]s.

use crate::detector::Rgb24Frame;

/// Detector tuning; [`MotionConfig::default`] is the design's values.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MotionConfig {
    /// Side of the grey grid frames are downscaled to.
    pub grid: usize,
    /// Background update weight per frame.
    pub alpha: f32,
    /// A cell changed when `|grey - background|` is above this (0..255).
    pub pixel_threshold: f32,
    /// A frame has motion when the eroded changed fraction is above this.
    pub min_fraction: f32,
    /// Relative change of the mean brightness that resets the background (IR switch).
    pub brightness_jump: f32,
}

impl Default for MotionConfig {
    fn default() -> Self {
        Self {
            grid: 96,
            alpha: 0.05,
            pixel_threshold: 15.0,
            min_fraction: 0.005,
            brightness_jump: 0.25,
        }
    }
}

/// Brightness under which the relative jump is measured against this floor instead (a near
/// black frame would otherwise "jump" on noise).
const BRIGHTNESS_FLOOR: f32 = 16.0;

/// The result of one frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MotionFrame {
    /// Eroded changed fraction of the grid (`0..=1`; 0 on a reset).
    pub fraction: f32,
    pub motion: bool,
    /// The background was (re)initialised from this frame (first frame or brightness jump).
    pub reset: bool,
}

/// One camera's motion detector.
#[derive(Debug, Clone)]
pub struct MotionDetector {
    config: MotionConfig,
    /// Empty until the first frame (or after [`Self::reset`]).
    background: Vec<f32>,
    grey: Vec<f32>,
    changed: Vec<bool>,
}

impl Default for MotionDetector {
    fn default() -> Self {
        Self::new(MotionConfig::default())
    }
}

impl MotionDetector {
    pub fn new(config: MotionConfig) -> Self {
        let n = config.grid * config.grid;
        Self {
            config,
            background: Vec::new(),
            grey: vec![0.0; n],
            changed: vec![false; n],
        }
    }

    pub const fn config(&self) -> &MotionConfig {
        &self.config
    }

    /// Forgets the background: the next frame initialises it and reports no motion.
    pub fn reset(&mut self) {
        self.background.clear();
    }

    /// Compares `frame` with the background, then updates the background.
    pub fn update(&mut self, frame: &Rgb24Frame<'_>) -> MotionFrame {
        let still = MotionFrame {
            fraction: 0.0,
            motion: false,
            reset: true,
        };
        let g = self.config.grid;
        if g == 0 || frame.width() == 0 || frame.height() == 0 {
            return MotionFrame {
                reset: false,
                ..still
            };
        }
        downscale_grey(frame, g, &mut self.grey);
        let mean = mean_of(&self.grey);
        if self.background.len() != self.grey.len() {
            self.background.clone_from(&self.grey);
            return still;
        }
        let bg_mean = mean_of(&self.background);
        if (mean - bg_mean).abs() / bg_mean.max(BRIGHTNESS_FLOOR) > self.config.brightness_jump {
            self.background.clone_from(&self.grey);
            return still;
        }
        for ((c, &v), &b) in self
            .changed
            .iter_mut()
            .zip(&self.grey)
            .zip(&self.background)
        {
            *c = (v - b).abs() > self.config.pixel_threshold;
        }
        let kept = eroded_count(&self.changed, g);
        let fraction = kept as f32 / (g * g) as f32;
        let alpha = self.config.alpha;
        for (b, &v) in self.background.iter_mut().zip(&self.grey) {
            *b += alpha * (v - *b);
        }
        MotionFrame {
            fraction,
            motion: fraction > self.config.min_fraction,
            reset: false,
        }
    }
}

fn mean_of(values: &[f32]) -> f32 {
    if values.is_empty() {
        return 0.0;
    }
    values.iter().sum::<f32>() / values.len() as f32
}

/// Area-average downscale of `frame` to a `g` x `g` grid of grey values (BT.601 luma).
fn downscale_grey(frame: &Rgb24Frame<'_>, g: usize, out: &mut [f32]) {
    let (w, h) = (frame.width() as usize, frame.height() as usize);
    let data = frame.data();
    let bounds = |i: usize, size: usize| {
        let lo = i * size / g;
        let hi = ((i + 1) * size / g).max(lo + 1).min(size);
        (lo.min(size - 1), hi)
    };
    for gy in 0..g {
        let (y0, y1) = bounds(gy, h);
        for gx in 0..g {
            let (x0, x1) = bounds(gx, w);
            let mut sum = 0u32;
            for y in y0..y1 {
                let row = &data[(y * w + x0) * 3..(y * w + x1) * 3];
                for p in row.as_chunks::<3>().0 {
                    sum +=
                        (77 * u32::from(p[0]) + 150 * u32::from(p[1]) + 29 * u32::from(p[2])) >> 8;
                }
            }
            let n = (y1 - y0) * (x1 - x0);
            out[gy * g + gx] = sum as f32 / n as f32;
        }
    }
}

/// Cells that changed together with all 8 neighbours (a 3x3 erosion; border cells never count).
fn eroded_count(changed: &[bool], g: usize) -> usize {
    if g < 3 {
        return 0;
    }
    let mut n = 0;
    for y in 1..g - 1 {
        for x in 1..g - 1 {
            let all = (y - 1..=y + 1).all(|yy| (x - 1..=x + 1).all(|xx| changed[yy * g + xx]));
            if all {
                n += 1;
            }
        }
    }
    n
}

/// A bucket with motion.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MotionSpan {
    pub start_ms: u64,
    pub end_ms: u64,
    /// Time with motion inside the bucket (`0..=end_ms - start_ms`).
    pub active_ms: u32,
    /// Highest changed fraction of a frame in the bucket.
    pub peak: f32,
}

#[derive(Debug, Clone, Copy)]
struct Open {
    start_ms: u64,
    active_ms: u64,
    peak: f32,
}

/// Folds per-frame results into buckets of `bucket_ms`, aligned to multiples of it.
///
/// A frame with motion credits the time since the previous frame (at most
/// [`MotionBuckets::MAX_CREDIT_MS`]; [`MotionBuckets::FIRST_CREDIT_MS`] for the first frame
/// after a flush) to its bucket.
#[derive(Debug, Clone)]
pub struct MotionBuckets {
    bucket_ms: u64,
    open: Option<Open>,
    last_ts: Option<u64>,
}

impl MotionBuckets {
    /// Most time one frame can credit (a stalled stream does not count as long motion).
    pub const MAX_CREDIT_MS: u64 = 1_000;
    /// Credit of a frame without a previous one (a 5 fps frame).
    pub const FIRST_CREDIT_MS: u64 = 200;
    /// An open bucket is closed this long after its end without a newer frame.
    pub const GRACE_MS: u64 = 2_000;

    pub fn new(bucket_ms: u64) -> Self {
        Self {
            bucket_ms: bucket_ms.max(1),
            open: None,
            last_ts: None,
        }
    }

    /// Adds one analysed frame; returns the previous bucket when this frame closed it and it had
    /// motion. Frames older than the open bucket are ignored.
    pub fn push(&mut self, ts_ms: u64, frame: &MotionFrame) -> Option<MotionSpan> {
        let start = ts_ms - ts_ms % self.bucket_ms;
        let mut closed = None;
        match self.open {
            Some(open) if start < open.start_ms => return None,
            Some(open) if start > open.start_ms => {
                closed = self.span(open);
                self.open = None;
            }
            _ => {}
        }
        let credit = self.last_ts.map_or(Self::FIRST_CREDIT_MS, |last| {
            ts_ms.saturating_sub(last).min(Self::MAX_CREDIT_MS)
        });
        self.last_ts = Some(ts_ms);
        let open = self.open.get_or_insert(Open {
            start_ms: start,
            active_ms: 0,
            peak: 0.0,
        });
        open.peak = open.peak.max(frame.fraction);
        if frame.motion {
            open.active_ms = (open.active_ms + credit).min(self.bucket_ms);
        }
        closed
    }

    /// Closes the open bucket (stream stopped, view changed, shutdown).
    pub fn flush(&mut self) -> Option<MotionSpan> {
        self.last_ts = None;
        self.open.take().and_then(|open| self.span(open))
    }

    /// Closes the open bucket once `now_ms` is [`Self::GRACE_MS`] past its end.
    pub fn flush_stale(&mut self, now_ms: u64) -> Option<MotionSpan> {
        match self.open {
            Some(open) if now_ms >= open.start_ms + self.bucket_ms + Self::GRACE_MS => self.flush(),
            _ => None,
        }
    }

    fn span(&self, open: Open) -> Option<MotionSpan> {
        (open.active_ms > 0).then(|| MotionSpan {
            start_ms: open.start_ms,
            end_ms: open.start_ms + self.bucket_ms,
            active_ms: u32::try_from(open.active_ms).unwrap_or(u32::MAX),
            peak: open.peak.clamp(0.0, 1.0),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: u32 = 384;
    const H: u32 = 384;

    fn flat(level: u8) -> Vec<u8> {
        vec![level; (W * H * 3) as usize]
    }

    /// A `size` x `size` square of `level` at (`x`, `y`) on `base`.
    fn with_square(mut data: Vec<u8>, x: usize, y: usize, size: usize, level: u8) -> Vec<u8> {
        for yy in y..y + size {
            for xx in x..x + size {
                let i = (yy * W as usize + xx) * 3;
                data[i..i + 3].fill(level);
            }
        }
        data
    }

    fn frame(data: &[u8]) -> Rgb24Frame<'_> {
        Rgb24Frame::new(W, H, data).unwrap()
    }

    #[test]
    fn first_frame_initialises_the_background() {
        let mut d = MotionDetector::default();
        let f = d.update(&frame(&flat(100)));
        assert!(f.reset && !f.motion);
        let f = d.update(&frame(&flat(100)));
        assert!(!f.reset && !f.motion);
        assert!(f.fraction.abs() < f32::EPSILON);
    }

    #[test]
    fn a_moving_object_is_motion() {
        let mut d = MotionDetector::default();
        d.update(&frame(&flat(100)));
        // 64x64 source pixels = 16x16 grid cells = 2.8 % of the grid (14x14 after erosion).
        let f = d.update(&frame(&with_square(flat(100), 100, 100, 64, 200)));
        assert!(f.motion, "{f:?}");
        let expected = (14 * 14) as f32 / (96 * 96) as f32;
        assert!((f.fraction - expected).abs() < 1e-6, "{}", f.fraction);
    }

    #[test]
    fn small_changes_and_isolated_cells_are_not_motion() {
        let mut d = MotionDetector::default();
        d.update(&frame(&flat(100)));
        // Below the pixel threshold.
        assert!(!d.update(&frame(&flat(110))).motion);
        // A big change in a single 4x4 block (one grid cell) is eroded away.
        let f = d.update(&frame(&with_square(flat(100), 200, 200, 4, 255)));
        assert!(!f.motion);
        assert!(f.fraction.abs() < f32::EPSILON);
        // 3x3 cells survive as one cell: 1/9216 is below 0.5 %.
        let f = d.update(&frame(&with_square(flat(100), 200, 200, 12, 255)));
        assert!(!f.motion);
        assert!(f.fraction > 0.0);
    }

    #[test]
    fn a_brightness_jump_resets_instead_of_motion() {
        let mut d = MotionDetector::default();
        d.update(&frame(&flat(100)));
        let f = d.update(&frame(&flat(160)));
        assert!(f.reset && !f.motion);
        // The new level is the background now.
        let f = d.update(&frame(&flat(160)));
        assert!(!f.reset && !f.motion);
        // A dark scene measures the jump against the floor, not against ~0.
        let mut d = MotionDetector::default();
        d.update(&frame(&flat(2)));
        assert!(!d.update(&frame(&flat(4))).reset);
    }

    #[test]
    fn the_background_absorbs_a_parked_object() {
        let mut d = MotionDetector::default();
        d.update(&frame(&flat(100)));
        let parked = with_square(flat(100), 100, 100, 64, 200);
        assert!(d.update(&frame(&parked)).motion);
        let mut frames = 1;
        while d.update(&frame(&parked)).motion {
            frames += 1;
            assert!(frames < 200, "never absorbed");
        }
        // (1 - 0.05)^n * 100 <= 15  ->  n >= 37.
        assert!((30..=45).contains(&frames), "{frames}");
    }

    #[test]
    fn reset_forgets_the_background() {
        let mut d = MotionDetector::default();
        d.update(&frame(&flat(100)));
        d.reset();
        let f = d.update(&frame(&with_square(flat(100), 100, 100, 64, 200)));
        assert!(f.reset && !f.motion);
    }

    #[test]
    fn odd_frame_sizes_are_downscaled() {
        let (w, h) = (100u32, 37u32);
        let data = vec![50u8; (w * h * 3) as usize];
        let mut d = MotionDetector::default();
        let f = Rgb24Frame::new(w, h, &data).unwrap();
        assert!(d.update(&f).reset);
        assert!(!d.update(&f).motion);
    }

    fn moving(fraction: f32) -> MotionFrame {
        MotionFrame {
            fraction,
            motion: true,
            reset: false,
        }
    }

    fn still() -> MotionFrame {
        MotionFrame {
            fraction: 0.001,
            motion: false,
            reset: false,
        }
    }

    #[test]
    fn buckets_credit_frame_gaps_and_close_on_the_next_bucket() {
        let mut b = MotionBuckets::new(10_000);
        assert_eq!(b.push(20_000, &moving(0.02)), None);
        assert_eq!(b.push(20_200, &moving(0.05)), None);
        assert_eq!(b.push(20_400, &still()), None);
        // A 5 s stall credits at most one second.
        assert_eq!(b.push(25_400, &moving(0.01)), None);
        let span = b.push(30_100, &still()).unwrap();
        assert_eq!(
            span,
            MotionSpan {
                start_ms: 20_000,
                end_ms: 30_000,
                active_ms: 200 + 200 + 1000,
                peak: 0.05,
            }
        );
        // A bucket without motion is never returned.
        assert_eq!(b.push(40_000, &still()), None);
        assert_eq!(b.flush(), None);
    }

    #[test]
    fn buckets_ignore_old_frames_and_flush_when_stale() {
        let mut b = MotionBuckets::new(10_000);
        b.push(20_000, &moving(0.1));
        assert_eq!(b.push(9_000, &moving(0.9)), None);
        assert_eq!(b.flush_stale(31_999), None);
        let span = b.flush_stale(32_000).unwrap();
        assert_eq!((span.start_ms, span.active_ms), (20_000, 200));
        assert!((span.peak - 0.1).abs() < f32::EPSILON);
        assert_eq!(b.flush(), None);
    }

    #[test]
    fn active_time_never_exceeds_the_bucket() {
        let mut b = MotionBuckets::new(1_000);
        for i in 0..20 {
            b.push(5_000 + i * 50, &moving(0.5));
        }
        assert_eq!(b.flush().unwrap().active_ms, 1_000);
    }
}
