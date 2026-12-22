//! `ToneTagger`: a deterministic test fake (no model) that scores a marker frequency.
//!
//! The fake camera's `--audio barks` scene and the synthetic fixtures emit short marker bursts
//! (1 kHz + 2 kHz, 150 ms). For every frame of a patch this tagger takes the contrast, in dB,
//! between the mel band nearest `marker_hz` and a reference: the larger of the median of all 64
//! bands and the bands 3 either side (so a loud tone elsewhere, whose leakage slopes down into
//! the marker band, does not count; a marker tone is narrow). The patch contrast is
//! the mean of its 8 highest frame contrasts (80 ms), so one 150 ms burst anywhere in the
//! 960 ms patch counts fully while a single-frame click does not; a whole-patch mean would
//! depend on where the burst falls and on the background level. Then
//! `bark = sigmoid((contrast - 15 dB) / 3 dB)`; every other kind is 0.

use crate::dsp::{MEL_BANDS, Patch};
use dd_vision::detector::EpActive;

use super::classes::KindScores;
use super::tagger::{NO_MODEL_SHA256, TagError, TagOutput, Tagger, TaggerInfo};

/// `20 / ln(10)`: natural-log magnitude to dB.
const DB_PER_NEPER: f32 = 8.685_889;
/// Frames averaged for the patch contrast.
const TOP_FRAMES: usize = 8;
const CONTRAST_DB: f32 = 15.0;
const SLOPE_DB: f32 = 3.0;
/// Distance of the neighbour bands in the reference.
const NEIGHBOUR_BANDS: usize = 3;

/// Lower and upper edge of the `YAMNet` mel filterbank (`params.py`).
const MEL_MIN_HZ: f64 = 125.0;
const MEL_MAX_HZ: f64 = 7500.0;

fn hz_to_mel(hz: f64) -> f64 {
    1127.0 * (1.0 + hz / 700.0).ln()
}

fn mel_to_hz(mel: f64) -> f64 {
    700.0 * ((mel / 1127.0).exp() - 1.0)
}

/// Centre frequency of each of the 64 mel bands (the peak of its triangle).
pub fn band_centres_hz() -> [f64; MEL_BANDS] {
    let lo = hz_to_mel(MEL_MIN_HZ);
    let hi = hz_to_mel(MEL_MAX_HZ);
    let step = (hi - lo) / (MEL_BANDS + 1) as f64;
    std::array::from_fn(|m| mel_to_hz(lo + step * (m + 1) as f64))
}

/// Index of the mel band whose centre is nearest to `hz`.
pub fn nearest_band(hz: f32) -> usize {
    let target = f64::from(hz);
    band_centres_hz()
        .iter()
        .enumerate()
        .min_by(|a, b| (a.1 - target).abs().total_cmp(&(b.1 - target).abs()))
        .map_or(0, |(i, _)| i)
}

/// The tone fake. `name` is `"tone"` and `sha256` is 64 zeros.
pub struct ToneTagger {
    band: usize,
    info: TaggerInfo,
    contrasts: Vec<f32>,
    row: [f32; MEL_BANDS],
}

impl ToneTagger {
    pub fn new(marker_hz: f32) -> Self {
        Self {
            band: nearest_band(marker_hz),
            info: TaggerInfo {
                name: "tone".to_owned(),
                sha256: NO_MODEL_SHA256.to_owned(),
                head: None,
                ep: EpActive::Cpu,
                ep_error: None,
            },
            contrasts: Vec::with_capacity(crate::dsp::PATCH_FRAMES),
            row: [0.0; MEL_BANDS],
        }
    }

    /// The mel band this tagger listens to.
    pub fn band(&self) -> usize {
        self.band
    }

    /// The bark score of one patch.
    pub fn score(&mut self, patch: &Patch) -> f32 {
        self.contrasts.clear();
        for frame in patch.data.as_chunks::<MEL_BANDS>().0 {
            let marker = frame[self.band];
            let below = frame[self.band.saturating_sub(NEIGHBOUR_BANDS)];
            let above = frame[(self.band + NEIGHBOUR_BANDS).min(MEL_BANDS - 1)];
            self.row = *frame;
            self.row.sort_unstable_by(f32::total_cmp);
            let median = f32::midpoint(self.row[MEL_BANDS / 2 - 1], self.row[MEL_BANDS / 2]);
            let reference = median.max(below).max(above);
            self.contrasts.push((marker - reference) * DB_PER_NEPER);
        }
        if self.contrasts.is_empty() {
            return 0.0;
        }
        self.contrasts.sort_unstable_by(|a, b| b.total_cmp(a));
        let top = &self.contrasts[..TOP_FRAMES.min(self.contrasts.len())];
        let contrast = top.iter().sum::<f32>() / top.len() as f32;
        sigmoid((contrast - CONTRAST_DB) / SLOPE_DB)
    }
}

fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

impl Tagger for ToneTagger {
    fn info(&self) -> &TaggerInfo {
        &self.info
    }

    fn infer(&mut self, patches: &[&Patch]) -> Result<Vec<TagOutput>, TagError> {
        Ok(patches
            .iter()
            .map(|p| {
                let bark = self.score(p);
                TagOutput {
                    kinds: KindScores {
                        bark,
                        ..KindScores::default()
                    },
                    top: [(0, 0.0); 3],
                    embedding: None,
                }
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use std::f32::consts::TAU;
    use std::sync::Arc;

    use super::*;
    use crate::dsp::{MelSpec, MelStream, Patcher, SAMPLE_RATE};

    fn patches(samples: &[f32]) -> Vec<Patch> {
        let mut stream = MelStream::new(Arc::new(MelSpec::yamnet()));
        let mut patcher = Patcher::new();
        let mut frames = Vec::new();
        stream.push(samples, &mut frames);
        frames.iter().filter_map(|f| patcher.push(f)).collect()
    }

    /// Deterministic low-level noise (LCG), so no test depends on a random crate.
    fn noise(n: usize, amp: f32) -> Vec<f32> {
        let mut x: u32 = 0x1234_5678;
        (0..n)
            .map(|_| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                ((x >> 8) as f32 / (1 << 24) as f32 - 0.5) * 2.0 * amp
            })
            .collect()
    }

    #[test]
    fn picks_the_nearest_band() {
        let centres = band_centres_hz();
        assert!(centres[0] > 125.0 && centres[63] < 7500.0);
        let b = nearest_band(1000.0);
        assert!((centres[b] - 1000.0).abs() < 40.0, "{}", centres[b]);
        assert_eq!(ToneTagger::new(1000.0).band(), b);
    }

    #[test]
    fn scores_bursts_high_and_noise_low() {
        let rate = SAMPLE_RATE as usize;
        let mut samples = noise(rate * 2, 0.001);
        // One 150 ms 1 kHz burst at 1.2 s, -6 dBFS.
        let start = rate * 12 / 10;
        for i in 0..rate * 15 / 100 {
            samples[start + i] += 0.5 * (TAU * 1000.0 * i as f32 / rate as f32).sin();
        }
        let mut tagger = ToneTagger::new(1000.0);
        let ps = patches(&samples);
        let refs: Vec<&Patch> = ps.iter().collect();
        let out = tagger.infer(&refs).unwrap();
        assert_eq!(out.len(), ps.len());
        for (p, o) in ps.iter().zip(&out) {
            let first_ms = p.first_frame * 10;
            let covers = first_ms <= 1300 && first_ms + 975 >= 1250;
            let quiet = first_ms + 975 < 1150;
            if covers {
                assert!(o.kinds.bark > 0.9, "patch at {first_ms} ms: {:?}", o.kinds);
            }
            if quiet {
                assert!(o.kinds.bark < 0.2, "patch at {first_ms} ms: {:?}", o.kinds);
            }
            assert_eq!(o.kinds.howl, 0.0);
            assert!(o.embedding.is_none());
        }
        assert_eq!(tagger.info().name, "tone");
        assert_eq!(tagger.info().sha256, NO_MODEL_SHA256);
    }

    #[test]
    fn other_tones_do_not_score() {
        let rate = SAMPLE_RATE as usize;
        let samples: Vec<f32> = (0..rate * 2)
            .map(|i| 0.3 * (TAU * 440.0 * i as f32 / rate as f32).sin())
            .collect();
        let mut tagger = ToneTagger::new(1000.0);
        for p in patches(&samples) {
            let s = tagger.score(&p);
            assert!(s < 0.2, "score {s}");
        }
    }
}
