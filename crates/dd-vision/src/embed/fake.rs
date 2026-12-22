//! A deterministic, model-free embedder for tests and CI: colour statistics of the crop's
//! centre in fixed slots of an [`EMBED_DIM`] vector.
//!
//! Features of the central 60 % of the crop (where the letterboxed dog is), each in 0..1:
//! mean R, G, B; mean luma; mean chroma (`max - min` channel); the mean luma of a 4 x 4 grid
//! (weighted [`GRID_WEIGHT`] so 16 slots do not drown the colour); an 8-bin hue histogram of
//! the pixels with chroma above [`HUE_MIN_CHROMA`] (fractions of all pixels); a constant
//! [`BIAS`] slot. The rest is 0 and the vector is L2-normalised. Like the real model, the same
//! crop always gives the same vector, differently coloured dogs land far apart, and a greyscale
//! (IR) crop has empty hue slots, so IR and day galleries differ.

use super::{EMBED_DIM, EMBED_SIZE, EmbedError, Embedder, EmbedderInfo, check_input, l2_normalise};
use crate::detector::EpActive;

/// Name and "sha256" the fake embedder reports (a posture head for it names this sha).
pub const FAKE_NAME: &str = "fake";

/// First and last slot of each feature group.
pub const SLOT_RGB: usize = 0;
pub const SLOT_LUMA: usize = 3;
pub const SLOT_CHROMA: usize = 4;
pub const SLOT_GRID: usize = 5;
pub const SLOT_HUE: usize = SLOT_GRID + GRID * GRID;
pub const SLOT_BIAS: usize = SLOT_HUE + HUE_BINS;

/// Grid cells per side.
pub const GRID: usize = 4;
/// Hue histogram bins (45 degrees each).
pub const HUE_BINS: usize = 8;
/// Pixels with less chroma than this have no meaningful hue.
pub const HUE_MIN_CHROMA: u8 = 16;
/// Weight of each grid slot.
pub const GRID_WEIGHT: f32 = 0.25;
/// The constant slot, so no crop gives a zero vector.
pub const BIAS: f32 = 0.05;
/// Fraction of the crop side trimmed on each side before the statistics (60 % kept).
const TRIM: f64 = 0.2;

/// See the module docs.
#[derive(Debug, Clone, Default)]
pub struct FakeEmbedder {
    embedded: u64,
}

impl FakeEmbedder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Crops embedded so far.
    pub const fn embedded(&self) -> u64 {
        self.embedded
    }
}

/// HSV hue of an rgb pixel, in 0..360 (0 for grey).
#[allow(clippy::many_single_char_names)] // the colour maths' own names
fn hue(r: f32, g: f32, b: f32) -> f32 {
    let (hi, lo) = (r.max(g).max(b), r.min(g).min(b));
    let c = hi - lo;
    if c <= 0.0 {
        return 0.0;
    }
    let h = if (hi - r).abs() < f32::EPSILON {
        ((g - b) / c).rem_euclid(6.0)
    } else if (hi - g).abs() < f32::EPSILON {
        (b - r) / c + 2.0
    } else {
        (r - g) / c + 4.0
    };
    h * 60.0
}

/// The feature vector of a crop (not normalised).
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::many_single_char_names
)] // pixel indices and bins; the colour maths' own names
fn features(rgb: &[u8]) -> Vec<f32> {
    let side = EMBED_SIZE as usize;
    let lo = (side as f64 * TRIM).round() as usize;
    let hi = side - lo;
    let span = hi - lo;
    let mut v = vec![0f32; EMBED_DIM];
    let mut grid = [0f64; GRID * GRID];
    let mut cells = [0u32; GRID * GRID];
    let mut sums = [0f64; 5];
    let mut hues = [0f64; HUE_BINS];
    for y in lo..hi {
        for x in lo..hi {
            let p = &rgb[(y * side + x) * 3..][..3];
            let (r, g, b) = (f32::from(p[0]), f32::from(p[1]), f32::from(p[2]));
            let luma = 0.299 * r + 0.587 * g + 0.114 * b;
            let chroma = p[0].max(p[1]).max(p[2]) - p[0].min(p[1]).min(p[2]);
            for (s, val) in sums.iter_mut().zip([r, g, b, luma, f32::from(chroma)]) {
                *s += f64::from(val);
            }
            let cell = ((y - lo) * GRID / span) * GRID + (x - lo) * GRID / span;
            grid[cell] += f64::from(luma);
            cells[cell] += 1;
            if chroma > HUE_MIN_CHROMA {
                let bin = ((hue(r, g, b) / 360.0 * HUE_BINS as f32) as usize).min(HUE_BINS - 1);
                hues[bin] += 1.0;
            }
        }
    }
    let n = (span * span) as f64;
    for (i, s) in sums.iter().enumerate() {
        v[SLOT_RGB + i] = (s / n / 255.0) as f32;
    }
    for (i, (s, &count)) in grid.iter().zip(&cells).enumerate() {
        v[SLOT_GRID + i] = (s / f64::from(count.max(1)) / 255.0) as f32 * GRID_WEIGHT;
    }
    for (i, count) in hues.iter().enumerate() {
        v[SLOT_HUE + i] = (count / n) as f32;
    }
    v[SLOT_BIAS] = BIAS;
    v
}

impl Embedder for FakeEmbedder {
    fn embed(&mut self, rgb: &[u8]) -> Result<Vec<f32>, EmbedError> {
        check_input(rgb)?;
        let mut v = features(rgb);
        l2_normalise(&mut v);
        self.embedded += 1;
        Ok(v)
    }

    fn info(&self) -> EmbedderInfo {
        EmbedderInfo {
            name: FAKE_NAME.to_owned(),
            sha256: FAKE_NAME.to_owned(),
            dim: EMBED_DIM,
            ep: EpActive::Cpu,
            ep_error: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slots_fit_and_do_not_overlap() {
        assert_eq!(SLOT_LUMA, SLOT_RGB + 3);
        assert_eq!(SLOT_CHROMA, SLOT_LUMA + 1);
        assert_eq!(SLOT_GRID, SLOT_CHROMA + 1);
        const { assert!(SLOT_BIAS < EMBED_DIM) };
    }

    #[test]
    fn hue_of_primaries_and_grey() {
        assert!(hue(255.0, 0.0, 0.0).abs() < 1e-3);
        assert!((hue(0.0, 255.0, 0.0) - 120.0).abs() < 1e-3);
        assert!((hue(0.0, 0.0, 255.0) - 240.0).abs() < 1e-3);
        assert!((hue(255.0, 0.0, 128.0) - 329.9).abs() < 0.2);
        assert!(hue(90.0, 90.0, 90.0).abs() < f32::EPSILON);
    }

    #[test]
    fn a_uniform_crop_fills_the_expected_slots() {
        let rgb = [200u8, 100, 0].repeat(EMBED_SIZE as usize * EMBED_SIZE as usize);
        let v = features(&rgb);
        assert!((v[SLOT_RGB] - 200.0 / 255.0).abs() < 1e-5);
        assert!((v[SLOT_CHROMA] - 200.0 / 255.0).abs() < 1e-5);
        // Hue 30 degrees: bin 0, every pixel.
        assert!((v[SLOT_HUE] - 1.0).abs() < 1e-6);
        assert!(v[SLOT_HUE + 1..SLOT_BIAS].iter().all(|&x| x == 0.0));
        assert!((v[SLOT_BIAS] - BIAS).abs() < f32::EPSILON);
        assert!(v[SLOT_BIAS + 1..].iter().all(|&x| x == 0.0));
        let luma = (0.299 * 200.0 + 0.587 * 100.0) / 255.0 * GRID_WEIGHT;
        assert!(
            v[SLOT_GRID..SLOT_HUE]
                .iter()
                .all(|&g| (g - luma).abs() < 1e-5)
        );
    }
}
