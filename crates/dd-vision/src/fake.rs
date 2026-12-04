//! Scripted fake detector for tests and CI (no model needed).
//!
//! It checks frames exactly like the real detector (size and length) and returns scripted
//! detections per call, so the daemon pipeline can be tested end to end with an ffmpeg lavfi
//! input and no model.

use std::fmt;

use crate::detector::{
    DetectError, Detection, Detector, DetectorInfo, EpStatus, Rgb24Frame, check_frame_size,
};

/// The RF-DETR N input size, the fake's default.
pub const DEFAULT_INPUT: (u32, u32) = (384, 384);

type Generator = Box<dyn FnMut(u64) -> Vec<Detection> + Send>;

enum Script {
    /// Call `i` returns `frames[i]`; past the end, nothing (or from the start when looping).
    Frames {
        frames: Vec<Vec<Detection>>,
        looping: bool,
    },
    /// Called with the 0-based call index.
    Generator(Generator),
}

/// A detector that returns scripted detections.
pub struct FakeDetector {
    script: Script,
    input: (u32, u32),
    calls: u64,
}

impl FakeDetector {
    /// Detects nothing, ever.
    pub fn empty() -> Self {
        Self::scripted(Vec::new())
    }

    /// Call `i` returns `frames[i]`, then nothing once the script ends.
    pub fn scripted(frames: Vec<Vec<Detection>>) -> Self {
        Self::with_script(Script::Frames {
            frames,
            looping: false,
        })
    }

    /// Like [`Self::scripted`], restarting from the first entry after the last.
    pub fn looping(frames: Vec<Vec<Detection>>) -> Self {
        Self::with_script(Script::Frames {
            frames,
            looping: true,
        })
    }

    /// Detections computed from the 0-based call index (e.g. a box moving a little per frame).
    pub fn from_fn(f: impl FnMut(u64) -> Vec<Detection> + Send + 'static) -> Self {
        Self::with_script(Script::Generator(Box::new(f)))
    }

    fn with_script(script: Script) -> Self {
        Self {
            script,
            input: DEFAULT_INPUT,
            calls: 0,
        }
    }

    /// Expect frames of this size instead of 384x384.
    #[must_use]
    pub fn with_input_size(mut self, width: u32, height: u32) -> Self {
        self.input = (width, height);
        self
    }

    /// Frames analysed so far (rejected frames do not count).
    pub const fn calls(&self) -> u64 {
        self.calls
    }
}

impl Default for FakeDetector {
    fn default() -> Self {
        Self::empty()
    }
}

impl fmt::Debug for FakeDetector {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let script = match &self.script {
            Script::Frames { frames, looping } => {
                format!("{} frames, looping: {looping}", frames.len())
            }
            Script::Generator(_) => "generator".to_owned(),
        };
        f.debug_struct("FakeDetector")
            .field("script", &script)
            .field("input", &self.input)
            .field("calls", &self.calls)
            .finish()
    }
}

impl Detector for FakeDetector {
    fn input_size(&self) -> (u32, u32) {
        self.input
    }

    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError> {
        check_frame_size(frame, self.input)?;
        let call = self.calls;
        self.calls += 1;
        let mut detections = match &mut self.script {
            Script::Frames { frames, looping } => {
                let len = frames.len() as u64;
                let index = if *looping && len > 0 {
                    call % len
                } else {
                    call
                };
                usize::try_from(index)
                    .ok()
                    .and_then(|i| frames.get(i))
                    .cloned()
                    .unwrap_or_default()
            }
            Script::Generator(f) => f(call),
        };
        detections.sort_by(|a, b| b.score.total_cmp(&a.score));
        Ok(detections)
    }

    fn info(&self) -> DetectorInfo {
        DetectorInfo {
            name: "fake".to_owned(),
            sha256: None,
            input: self.input,
            ep: EpStatus::cpu_only(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::classes::ObjectClass;
    use crate::detector::BBox;

    const NONE: [Detection; 0] = [];

    fn dog(score: f32) -> Detection {
        Detection::new(ObjectClass::Dog, score, BBox::new(0.1, 0.2, 0.3, 0.4))
    }

    fn frame(data: &[u8], w: u32, h: u32) -> Rgb24Frame<'_> {
        Rgb24Frame::new(w, h, data).unwrap()
    }

    #[test]
    fn scripted_then_empty() {
        let data = vec![0u8; 384 * 384 * 3];
        let f = frame(&data, 384, 384);
        let mut d = FakeDetector::scripted(vec![vec![dog(0.9)], vec![]]);
        assert_eq!(d.detect(&f).unwrap(), [dog(0.9)]);
        assert_eq!(d.detect(&f).unwrap(), NONE);
        assert_eq!(d.detect(&f).unwrap(), NONE);
        assert_eq!(d.calls(), 3);
    }

    #[test]
    fn looping_restarts() {
        let data = vec![0u8; 12];
        let f = frame(&data, 2, 2);
        let mut d =
            FakeDetector::looping(vec![vec![dog(0.9)], vec![dog(0.5)]]).with_input_size(2, 2);
        let scores: Vec<f32> = (0..4).map(|_| d.detect(&f).unwrap()[0].score).collect();
        assert_eq!(scores, [0.9, 0.5, 0.9, 0.5]);
        let mut empty = FakeDetector::looping(vec![]).with_input_size(2, 2);
        assert_eq!(empty.detect(&f).unwrap(), NONE);
    }

    #[test]
    fn generator_gets_the_call_index_and_output_is_sorted() {
        let data = vec![0u8; 12];
        let f = frame(&data, 2, 2);
        let mut d = FakeDetector::from_fn(|i| {
            vec![
                dog(0.3),
                Detection::new(ObjectClass::Cat, 0.4 + i as f32 / 10.0, BBox::default()),
            ]
        })
        .with_input_size(2, 2);
        let first = d.detect(&f).unwrap();
        assert_eq!(first[0].class, ObjectClass::Cat);
        assert!((first[0].score - 0.4).abs() < 1e-6);
        let second = d.detect(&f).unwrap();
        assert!((second[0].score - 0.5).abs() < 1e-6);
    }

    #[test]
    fn rejects_frames_of_another_size_like_the_real_detector() {
        let data = vec![0u8; 12];
        let mut d = FakeDetector::scripted(vec![vec![dog(0.9)]]);
        assert!(matches!(
            d.detect(&frame(&data, 2, 2)),
            Err(DetectError::FrameSize { .. })
        ));
        assert_eq!(d.calls(), 0);
        assert_eq!(d.input_size(), DEFAULT_INPUT);
    }

    #[test]
    fn info_and_trait_object() {
        let d: Box<dyn Detector> = Box::new(FakeDetector::default());
        let info = d.info();
        assert_eq!(info.name, "fake");
        assert_eq!(info.input, (384, 384));
        assert_eq!(info.ep, EpStatus::cpu_only());
        assert!(format!("{:?}", FakeDetector::empty()).contains("0 frames"));
    }
}
