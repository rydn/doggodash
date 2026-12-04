#![allow(clippy::cast_possible_truncation)]
//! Streaming log-mel spectrogram: periodic Hann, 400/160/512, magnitude, TF mel matrix.

use std::sync::Arc;

use realfft::num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex};

use super::{ENERGY_FLOOR_DB, FFT_LEN, FRAME_LEN, HOP, LOG_OFFSET, MEL_BANDS, SAMPLE_RATE};

const BINS: usize = FFT_LEN / 2 + 1;
const LOWER_HZ: f64 = 125.0;
const UPPER_HZ: f64 = 7500.0;

fn hz_to_mel(f: f64) -> f64 {
    1127.0 * (1.0 + f / 700.0).ln()
}

/// Window and mel matrix. Cheap to share between streams through an `Arc`.
pub struct MelSpec {
    window: Vec<f64>,
    /// `BINS * MEL_BANDS`, row-major `[bin][band]`.
    matrix: Vec<f32>,
    /// Per band: first bin with a non-zero weight and the weights from there.
    bands: Vec<(usize, Vec<f64>)>,
}

impl MelSpec {
    /// The `YAMNet` parameters (64 bands, 125-7500 Hz).
    pub fn yamnet() -> Self {
        let window = (0..FRAME_LEN)
            .map(|n| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * n as f64 / FRAME_LEN as f64).cos())
            .collect();

        let lo_mel = hz_to_mel(LOWER_HZ);
        let hi_mel = hz_to_mel(UPPER_HZ);
        let edges: Vec<f64> = (0..MEL_BANDS + 2)
            .map(|i| lo_mel + (hi_mel - lo_mel) * i as f64 / (MEL_BANDS + 1) as f64)
            .collect();
        let nyquist = f64::from(SAMPLE_RATE) / 2.0;
        let mut wide = vec![0.0f64; BINS * MEL_BANDS];
        // The DC row stays zero, as in tf.signal.linear_to_mel_weight_matrix.
        for bin in 1..BINS {
            let x = hz_to_mel(nyquist * bin as f64 / (BINS - 1) as f64);
            for m in 0..MEL_BANDS {
                let (lo, c, hi) = (edges[m], edges[m + 1], edges[m + 2]);
                let w = ((x - lo) / (c - lo)).min((hi - x) / (hi - c)).max(0.0);
                wide[bin * MEL_BANDS + m] = w;
            }
        }
        let bands = (0..MEL_BANDS)
            .map(|m| {
                let col = |b: usize| wide[b * MEL_BANDS + m];
                let first = (0..BINS).find(|&b| col(b) > 0.0).unwrap_or(0);
                let last = (0..BINS).rev().find(|&b| col(b) > 0.0).unwrap_or(first);
                (first, (first..=last).map(col).collect())
            })
            .collect();
        let matrix = wide.iter().map(|&w| w as f32).collect();
        Self {
            window,
            matrix,
            bands,
        }
    }

    /// Mel weights, `257 * 64` row-major `[bin][band]`.
    pub fn matrix(&self) -> &[f32] {
        &self.matrix
    }
}

/// One 10 ms log-mel frame with the side signals the gate and onset detector need.
#[derive(Debug, Clone)]
pub struct MelFrame {
    pub index: u64,
    pub log_mel: [f32; MEL_BANDS],
    /// Frame RMS in dBFS, floored at -120.
    pub energy_db: f32,
    /// Sum over bands of the positive log-mel change from the previous frame.
    pub flux: f32,
}

/// Chunking-independent streaming front end.
pub struct MelStream {
    spec: Arc<MelSpec>,
    fft: Arc<dyn RealToComplex<f64>>,
    buf: Vec<f32>,
    frame: Vec<f64>,
    spectrum: Vec<Complex<f64>>,
    scratch: Vec<Complex<f64>>,
    mags: Vec<f64>,
    prev: Option<[f32; MEL_BANDS]>,
    next_index: u64,
}

impl MelStream {
    pub fn new(spec: Arc<MelSpec>) -> Self {
        let fft = RealFftPlanner::<f64>::new().plan_fft_forward(FFT_LEN);
        let spectrum = fft.make_output_vec();
        let scratch = fft.make_scratch_vec();
        Self {
            spec,
            fft,
            buf: Vec::with_capacity(FRAME_LEN * 8),
            frame: vec![0.0; FFT_LEN],
            spectrum,
            scratch,
            mags: vec![0.0; BINS],
            prev: None,
            next_index: 0,
        }
    }

    /// Appends samples and pushes every frame that became complete onto `out`.
    pub fn push(&mut self, samples: &[f32], out: &mut Vec<MelFrame>) {
        self.buf.extend_from_slice(samples);
        let mut pos = 0;
        while self.buf.len() - pos >= FRAME_LEN {
            let f = self.process(pos);
            out.push(f);
            pos += HOP;
        }
        self.buf.drain(..pos);
    }

    /// Forgets all state; the next sample starts frame 0.
    pub fn reset(&mut self) {
        self.buf.clear();
        self.prev = None;
        self.next_index = 0;
    }

    fn process(&mut self, pos: usize) -> MelFrame {
        let raw = &self.buf[pos..pos + FRAME_LEN];
        let mut sum_sq = 0.0f64;
        for (i, &s) in raw.iter().enumerate() {
            let s = f64::from(s);
            sum_sq += s * s;
            self.frame[i] = s * self.spec.window[i];
        }
        self.frame[FRAME_LEN..].fill(0.0);
        let rms = (sum_sq / FRAME_LEN as f64).sqrt();
        let energy_db = if rms > 0.0 {
            ((20.0 * rms.log10()) as f32).max(ENERGY_FLOOR_DB)
        } else {
            ENERGY_FLOOR_DB
        };

        // Sizes are fixed by construction, so the transform cannot fail.
        self.fft
            .process_with_scratch(&mut self.frame, &mut self.spectrum, &mut self.scratch)
            .expect("fft buffer sizes are fixed");
        for (m, c) in self.mags.iter_mut().zip(&self.spectrum) {
            *m = c.norm();
        }

        let mut log_mel = [0.0f32; MEL_BANDS];
        let mut flux = 0.0f32;
        for (b, (first, weights)) in self.spec.bands.iter().enumerate() {
            let mut acc = 0.0f64;
            for (w, m) in weights.iter().zip(&self.mags[*first..]) {
                acc += w * m;
            }
            let v = (acc + f64::from(LOG_OFFSET)).ln() as f32;
            log_mel[b] = v;
            if let Some(prev) = &self.prev {
                flux += (v - prev[b]).max(0.0);
            }
        }
        self.prev = Some(log_mel);
        let index = self.next_index;
        self.next_index += 1;
        MelFrame {
            index,
            log_mel,
            energy_db,
            flux,
        }
    }
}

/// Log-mel of a whole buffer in one call (parity tests, replay).
pub fn log_mel_batch(spec: &MelSpec, samples: &[f32]) -> Vec<[f32; MEL_BANDS]> {
    let mut stream = MelStream::new(Arc::new(MelSpec {
        window: spec.window.clone(),
        matrix: spec.matrix.clone(),
        bands: spec.bands.clone(),
    }));
    let mut frames = Vec::new();
    stream.push(samples, &mut frames);
    frames.into_iter().map(|f| f.log_mel).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(freq: f32, n: usize, amp: f32) -> Vec<f32> {
        (0..n)
            .map(|i| amp * (2.0 * std::f32::consts::PI * freq * i as f32 / 16_000.0).sin())
            .collect()
    }

    #[test]
    fn matrix_shape_and_dc_row() {
        let spec = MelSpec::yamnet();
        assert_eq!(spec.matrix().len(), 257 * 64);
        assert!(spec.matrix()[..64].iter().all(|&w| w == 0.0));
        assert!(spec.matrix().iter().all(|&w| (0.0..=1.0).contains(&w)));
        // Every band has some weight.
        for m in 0..64 {
            assert!(
                (0..257).any(|b| spec.matrix()[b * 64 + m] > 0.0),
                "band {m}"
            );
        }
    }

    #[test]
    fn frame_count_matches_tf_stft() {
        let spec = MelSpec::yamnet();
        let n = 15_600;
        let frames = log_mel_batch(&spec, &tone(440.0, n, 0.5));
        assert_eq!(frames.len(), 96);
        assert_eq!(log_mel_batch(&spec, &tone(440.0, n - 1, 0.5)).len(), 95);
    }

    #[test]
    fn chunking_does_not_change_output() {
        let spec = Arc::new(MelSpec::yamnet());
        let pcm: Vec<f32> = (0..40_000)
            .map(|i| ((i * 7919 % 2003) as f32 / 2003.0 - 0.5) * 0.3)
            .collect();
        let batch = log_mel_batch(&spec, &pcm);
        let mut stream = MelStream::new(spec);
        let mut frames = Vec::new();
        for chunk in pcm.chunks(1_600) {
            stream.push(chunk, &mut frames);
        }
        assert_eq!(frames.len(), batch.len());
        for (a, b) in frames.iter().zip(&batch) {
            assert_eq!(&a.log_mel, b);
        }
        assert_eq!(frames.last().map(|f| f.index), Some(batch.len() as u64 - 1));
    }

    #[test]
    fn tone_peaks_in_the_expected_band() {
        let spec = MelSpec::yamnet();
        let frames = log_mel_batch(&spec, &tone(1000.0, 4_000, 0.5));
        let f = &frames[5];
        let peak = (0..64).max_by(|&a, &b| f[a].total_cmp(&f[b])).unwrap();
        // 1 kHz is mel 1000 of [mel(125)=185, mel(7500)=2840]: about band 20.
        assert!((18..=23).contains(&peak), "peak band {peak}");
    }

    #[test]
    fn energy_db_matches_amplitude() {
        let spec = Arc::new(MelSpec::yamnet());
        let mut stream = MelStream::new(spec);
        let mut out = Vec::new();
        stream.push(&tone(1000.0, 4_000, 0.5), &mut out);
        // RMS of a 0.5 sine is 0.3536 = -9.03 dBFS.
        assert!(
            (out[3].energy_db + 9.03).abs() < 0.3,
            "{}",
            out[3].energy_db
        );
        out.clear();
        stream.reset();
        stream.push(&[0.0; 800], &mut out);
        assert_eq!(out[0].index, 0);
        assert_eq!(out[0].energy_db, ENERGY_FLOOR_DB);
        assert_eq!(out[0].flux, 0.0);
    }
}
