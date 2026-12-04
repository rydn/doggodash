//! rgb24 to f32 NCHW with `ImageNet` mean and std, into a reused buffer.
//!
//! Model contract (`models/MODELS.md`): RGB, /255, then mean `[0.485, 0.456, 0.406]` and std
//! `[0.229, 0.224, 0.225]`, NCHW, batch 1. The resize (stretch, bilinear) happens in ffmpeg, so
//! frames arrive at the model's input size and are not resized here.

use crate::detector::{DetectError, Rgb24Frame, check_frame_size};

pub const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
pub const STD: [f32; 3] = [0.229, 0.224, 0.225];

/// Converts frames of one size into the model's input tensor data. The output buffer and a
/// 3 x 256 lookup table are allocated once; `fill` does not allocate.
#[derive(Debug, Clone)]
pub struct Preprocessor {
    size: (u32, u32),
    lut: [[f32; 256]; 3],
    buf: Vec<f32>,
}

impl Preprocessor {
    /// For frames of `width` x `height`.
    pub fn new(width: u32, height: u32) -> Self {
        let mut lut = [[0f32; 256]; 3];
        for (c, table) in lut.iter_mut().enumerate() {
            for (v, slot) in (0u8..=255).zip(table.iter_mut()) {
                *slot = (f32::from(v) / 255.0 - MEAN[c]) / STD[c];
            }
        }
        let plane = width as usize * height as usize;
        Self {
            size: (width, height),
            lut,
            buf: vec![0.0; 3 * plane],
        }
    }

    /// The (width, height) this preprocessor expects.
    pub const fn size(&self) -> (u32, u32) {
        self.size
    }

    /// The tensor shape `[1, 3, height, width]`.
    pub fn shape(&self) -> [usize; 4] {
        [1, 3, self.size.1 as usize, self.size.0 as usize]
    }

    /// Writes `frame` as normalised NCHW into the internal buffer and returns it.
    pub fn fill(&mut self, frame: &Rgb24Frame<'_>) -> Result<&[f32], DetectError> {
        check_frame_size(frame, self.size)?;
        let plane = self.buf.len() / 3;
        let (r, rest) = self.buf.split_at_mut(plane);
        let (g, b) = rest.split_at_mut(plane);
        let [lr, lg, lb] = &self.lut;
        for (i, &[pr, pg, pb]) in frame.data().as_chunks::<3>().0.iter().enumerate() {
            r[i] = lr[usize::from(pr)];
            g[i] = lg[usize::from(pg)];
            b[i] = lb[usize::from(pb)];
        }
        Ok(&self.buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn norm(v: u8, c: usize) -> f32 {
        (f32::from(v) / 255.0 - MEAN[c]) / STD[c]
    }

    #[test]
    fn writes_planar_normalised_rgb() {
        // 2x1 frame: a red-ish pixel then a blue-ish one.
        let data = [200u8, 10, 20, 0, 128, 255];
        let frame = Rgb24Frame::new(2, 1, &data).unwrap();
        let mut pre = Preprocessor::new(2, 1);
        assert_eq!(pre.shape(), [1, 3, 1, 2]);
        let out = pre.fill(&frame).unwrap().to_vec();
        let expected = [
            norm(200, 0),
            norm(0, 0),
            norm(10, 1),
            norm(128, 1),
            norm(20, 2),
            norm(255, 2),
        ];
        assert_eq!(out.len(), expected.len());
        for (a, b) in out.iter().zip(expected) {
            assert!((a - b).abs() < 1e-6, "{a} vs {b}");
        }
    }

    #[test]
    fn grey_matches_the_inference_bench_formula() {
        let data = vec![128u8; 2 * 2 * 3];
        let frame = Rgb24Frame::new(2, 2, &data).unwrap();
        let mut pre = Preprocessor::new(2, 2);
        let out = pre.fill(&frame).unwrap();
        assert!((out[0] - (128.0 / 255.0 - 0.485) / 0.229).abs() < 1e-6);
        assert!((out[8] - (128.0 / 255.0 - 0.406) / 0.225).abs() < 1e-6);
    }

    #[test]
    fn reuses_its_buffer() {
        let mut pre = Preprocessor::new(4, 4);
        let a = vec![1u8; 48];
        let b = vec![2u8; 48];
        let p1 = pre
            .fill(&Rgb24Frame::new(4, 4, &a).unwrap())
            .unwrap()
            .as_ptr();
        let p2 = pre
            .fill(&Rgb24Frame::new(4, 4, &b).unwrap())
            .unwrap()
            .as_ptr();
        assert_eq!(p1, p2);
    }

    #[test]
    fn rejects_other_sizes() {
        let data = vec![0u8; 3 * 3 * 3];
        let frame = Rgb24Frame::new(3, 3, &data).unwrap();
        let mut pre = Preprocessor::new(4, 4);
        assert!(matches!(
            pre.fill(&frame),
            Err(DetectError::FrameSize { .. })
        ));
    }
}
