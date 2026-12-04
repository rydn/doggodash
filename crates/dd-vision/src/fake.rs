//! Scripted fake detector for tests and CI (no model needed).
//!
//! It checks frames exactly like the real detector (size and length) and returns scripted
//! detections per call, so the daemon pipeline can be tested end to end with an ffmpeg lavfi
//! input and no model. [`FakeDetector::color_blob`] looks at the pixels instead: it finds
//! solid-colour rectangles (a lavfi `drawbox`) and, like RF-DETR N, misses them when they are
//! too small in its input, so tiles and crops can be tested end to end too;
//! [`FakeDetector::color_blobs`] does the same for several colours at once (two dogs).

use std::fmt;

use crate::classes::ObjectClass;
use crate::detector::{
    BBox, DetectError, Detection, Detector, DetectorInfo, EpStatus, Rgb24Frame, check_frame_size,
};

/// The RF-DETR N input size, the fake's default.
pub const DEFAULT_INPUT: (u32, u32) = (384, 384);

/// Per-channel tolerance of [`FakeDetector::color_blob`] by default: room for the yuv420p round
/// trip and video compression, still far from a natural background for a saturated colour.
pub const DEFAULT_COLOR_TOLERANCE: u8 = 48;

type Generator = Box<dyn FnMut(u64) -> Vec<Detection> + Send>;

enum Script {
    /// Call `i` returns `frames[i]`; past the end, nothing (or from the start when looping).
    Frames {
        frames: Vec<Vec<Detection>>,
        looping: bool,
    },
    /// Called with the 0-based call index.
    Generator(Generator),
    /// Looks for blobs of one or more colours in the frame.
    ColorBlob(Vec<ColorBlob>),
}

/// What [`FakeDetector::color_blob`] looks for.
#[derive(Debug, Clone, Copy, PartialEq)]
struct ColorBlob {
    rgb: [u8; 3],
    tolerance: u8,
    class: ObjectClass,
    score: f32,
    min_px_h: usize,
}

impl ColorBlob {
    /// One detection per 4-connected blob of matching pixels at least `min_px_h` rows tall: its
    /// bounding box, normalised to the frame, top-left blobs first.
    fn detect(&self, frame: &Rgb24Frame<'_>) -> Vec<Detection> {
        let (w, h) = (frame.width() as usize, frame.height() as usize);
        let mask: Vec<bool> = frame
            .data()
            .as_chunks::<3>()
            .0
            .iter()
            .map(|p| {
                p.iter()
                    .zip(self.rgb)
                    .all(|(&v, c)| v.abs_diff(c) <= self.tolerance)
            })
            .collect();
        let mut seen = vec![false; mask.len()];
        let mut stack = Vec::new();
        let mut found = Vec::new();
        for start in 0..mask.len() {
            if !mask[start] || seen[start] {
                continue;
            }
            seen[start] = true;
            stack.push(start);
            let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0, 0);
            while let Some(i) = stack.pop() {
                let (x, y) = (i % w, i / w);
                (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
                let neighbours = [
                    (x > 0).then(|| i - 1),
                    (x + 1 < w).then(|| i + 1),
                    (y > 0).then(|| i - w),
                    (y + 1 < h).then(|| i + w),
                ];
                for n in neighbours.into_iter().flatten() {
                    if mask[n] && !seen[n] {
                        seen[n] = true;
                        stack.push(n);
                    }
                }
            }
            let (bw, bh) = (x1 + 1 - x0, y1 + 1 - y0);
            if bh >= self.min_px_h {
                let bbox = BBox::new(
                    x0 as f32 / w as f32,
                    y0 as f32 / h as f32,
                    bw as f32 / w as f32,
                    bh as f32 / h as f32,
                );
                found.push(Detection::new(self.class, self.score, bbox));
            }
        }
        found
    }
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

    /// Detects every solid `rgb` rectangle (each channel within [`DEFAULT_COLOR_TOLERANCE`]) as
    /// `class` with `score`, but only when it is at least `min_px_h` pixels tall in the
    /// detector's input: the size cliff of RF-DETR N, which tiles and crops work around.
    pub fn color_blob(rgb: [u8; 3], class: ObjectClass, score: f32, min_px_h: u32) -> Self {
        Self::color_blobs(&[(rgb, class)], score, min_px_h)
    }

    /// [`Self::color_blob`] for several colours at once, each with its own class: one detector
    /// finds e.g. two differently coloured dogs. Detections follow `blobs` order, then position.
    pub fn color_blobs(blobs: &[([u8; 3], ObjectClass)], score: f32, min_px_h: u32) -> Self {
        Self::with_script(Script::ColorBlob(
            blobs
                .iter()
                .map(|&(rgb, class)| ColorBlob {
                    rgb,
                    tolerance: DEFAULT_COLOR_TOLERANCE,
                    class,
                    score,
                    min_px_h: min_px_h as usize,
                })
                .collect(),
        ))
    }

    /// A [`Self::color_blob`] detector with another per-channel tolerance (no effect on the
    /// scripted detectors).
    #[must_use]
    pub fn with_color_tolerance(mut self, tolerance: u8) -> Self {
        if let Script::ColorBlob(blobs) = &mut self.script {
            for blob in blobs {
                blob.tolerance = tolerance;
            }
        }
        self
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
            Script::ColorBlob(blobs) => format!("{blobs:?}"),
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
            Script::ColorBlob(blobs) => blobs.iter().flat_map(|b| b.detect(frame)).collect(),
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

    /// A `w` x `h` grey frame with filled `[x, y, w, h]` rectangles of `rgb`.
    fn canvas(w: usize, h: usize, rects: &[[usize; 4]], rgb: [u8; 3]) -> Vec<u8> {
        let mut data = vec![90u8; w * h * 3];
        for &[rx, ry, rw, rh] in rects {
            for y in ry..ry + rh {
                for x in rx..rx + rw {
                    data[(y * w + x) * 3..][..3].copy_from_slice(&rgb);
                }
            }
        }
        data
    }

    const MAGENTA: [u8; 3] = [255, 0, 255];

    #[test]
    fn color_blob_finds_rectangles_tall_enough() {
        let data = canvas(384, 384, &[[48, 96, 80, 64], [300, 10, 40, 63]], MAGENTA);
        let mut d = FakeDetector::color_blob(MAGENTA, ObjectClass::Dog, 0.8, 64);
        let found = d.detect(&frame(&data, 384, 384)).unwrap();
        // The 63 px tall one is under the cliff.
        assert_eq!(
            found,
            [Detection::new(
                ObjectClass::Dog,
                0.8,
                BBox::new(48.0 / 384.0, 96.0 / 384.0, 80.0 / 384.0, 64.0 / 384.0)
            )]
        );
        let mut low = FakeDetector::color_blob(MAGENTA, ObjectClass::Dog, 0.8, 63);
        assert_eq!(low.detect(&frame(&data, 384, 384)).unwrap().len(), 2);
        assert_eq!(low.calls(), 1);
    }

    #[test]
    fn color_blob_tolerance_and_other_sizes() {
        // yuv round trips shift the colour a little; grey is far away.
        let data = canvas(64, 32, &[[0, 0, 8, 32]], [230, 20, 250]);
        let mut d =
            FakeDetector::color_blob(MAGENTA, ObjectClass::Cat, 0.6, 4).with_input_size(64, 32);
        let found = d.detect(&frame(&data, 64, 32)).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].bbox, BBox::new(0.0, 0.0, 0.125, 1.0));
        assert_eq!(d.info().input, (64, 32));
        let mut strict = FakeDetector::color_blob(MAGENTA, ObjectClass::Cat, 0.6, 4)
            .with_color_tolerance(10)
            .with_input_size(64, 32);
        assert_eq!(strict.detect(&frame(&data, 64, 32)).unwrap(), NONE);
        assert!(format!("{strict:?}").contains("ColorBlob"));
        assert!(matches!(
            strict.detect(&frame(&vec![0u8; 384 * 384 * 3], 384, 384)),
            Err(DetectError::FrameSize { .. })
        ));
    }

    #[test]
    fn color_blobs_find_each_colour_with_its_class() {
        const CYAN: [u8; 3] = [0, 255, 255];
        let mut data = canvas(384, 384, &[[20, 20, 80, 80]], MAGENTA);
        for y in 200..300 {
            for x in 200..260 {
                data[(y * 384 + x) * 3..][..3].copy_from_slice(&CYAN);
            }
        }
        let mut d = FakeDetector::color_blobs(
            &[(MAGENTA, ObjectClass::Dog), (CYAN, ObjectClass::Cat)],
            0.7,
            64,
        );
        let found = d.detect(&frame(&data, 384, 384)).unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].class, ObjectClass::Dog);
        assert_eq!(
            found[0].bbox,
            BBox::new(20.0 / 384.0, 20.0 / 384.0, 80.0 / 384.0, 80.0 / 384.0)
        );
        assert_eq!(found[1].class, ObjectClass::Cat);
        assert_eq!(
            found[1].bbox,
            BBox::new(200.0 / 384.0, 200.0 / 384.0, 60.0 / 384.0, 100.0 / 384.0)
        );
        // The tolerance applies to every colour; 0 still matches the exact colours.
        let mut strict = FakeDetector::color_blobs(
            &[(MAGENTA, ObjectClass::Dog), (CYAN, ObjectClass::Dog)],
            0.7,
            64,
        )
        .with_color_tolerance(0);
        assert_eq!(strict.detect(&frame(&data, 384, 384)).unwrap().len(), 2);
        assert_eq!(
            FakeDetector::color_blobs(&[], 0.7, 1)
                .detect(&frame(&data, 384, 384))
                .unwrap(),
            NONE
        );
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
