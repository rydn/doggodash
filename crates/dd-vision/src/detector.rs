//! The `Detector` trait, detections and detector info.
//!
//! Boxes are normalised to the source frame (0..1 on both axes, origin top left). The model input
//! is the frame stretched to a square (the model contract, see `models/MODELS.md`), so a box
//! normalised to the model input is the same box normalised to the 16:9 camera frame.

use serde::{Deserialize, Serialize};

use crate::classes::ObjectClass;

/// A borrowed rgb24 frame: `width * height` pixels, 3 bytes each (R, G, B), rows top to bottom,
/// no padding. This is what ffmpeg's `-f rawvideo -pix_fmt rgb24` writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgb24Frame<'a> {
    width: u32,
    height: u32,
    data: &'a [u8],
}

impl<'a> Rgb24Frame<'a> {
    /// Wraps `data`; fails when its length is not `width * height * 3`.
    pub fn new(width: u32, height: u32, data: &'a [u8]) -> Result<Self, DetectError> {
        let expected = rgb24_len(width, height);
        if data.len() != expected {
            return Err(DetectError::FrameData {
                expected,
                got: data.len(),
            });
        }
        Ok(Self {
            width,
            height,
            data,
        })
    }

    pub const fn width(&self) -> u32 {
        self.width
    }

    pub const fn height(&self) -> u32 {
        self.height
    }

    pub const fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// The pixels, `width * height * 3` bytes.
    pub const fn data(&self) -> &'a [u8] {
        self.data
    }
}

/// Bytes of an rgb24 frame of this size.
pub const fn rgb24_len(width: u32, height: u32) -> usize {
    width as usize * height as usize * 3
}

/// A box normalised to the frame: top-left corner (`x`, `y`) and size (`w`, `h`), all 0..1.
/// Serialised as `[x, y, w, h]`, the protocol's box shape.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(from = "[f32; 4]", into = "[f32; 4]")]
pub struct BBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl BBox {
    pub const fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }

    /// From a centre and a size (RF-DETR's `dets` layout).
    pub fn from_centre(cx: f32, cy: f32, w: f32, h: f32) -> Self {
        Self::new(cx - w / 2.0, cy - h / 2.0, w, h)
    }

    /// From corners (x0, y0) and (x1, y1).
    pub fn from_corners(x0: f32, y0: f32, x1: f32, y1: f32) -> Self {
        Self::new(x0, y0, x1 - x0, y1 - y0)
    }

    pub fn x1(&self) -> f32 {
        self.x + self.w
    }

    pub fn y1(&self) -> f32 {
        self.y + self.h
    }

    /// Area as a fraction of the frame (0 for degenerate boxes).
    pub fn area(&self) -> f32 {
        self.w.max(0.0) * self.h.max(0.0)
    }

    /// Centre point (x, y).
    pub fn centre(&self) -> (f32, f32) {
        (self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    /// Bottom-centre point (x, y): where an animal touches the ground, used for zones.
    pub fn bottom_centre(&self) -> (f32, f32) {
        (self.x + self.w / 2.0, self.y1())
    }

    /// The part of this box inside the frame (0..1); may be degenerate (zero area).
    #[must_use]
    pub fn clamped(&self) -> Self {
        let x0 = self.x.clamp(0.0, 1.0);
        let y0 = self.y.clamp(0.0, 1.0);
        let x1 = self.x1().clamp(0.0, 1.0);
        let y1 = self.y1().clamp(0.0, 1.0);
        Self::from_corners(x0, y0, x1.max(x0), y1.max(y0))
    }

    /// Intersection over union; 0 when either box has no area.
    pub fn iou(&self, other: &Self) -> f32 {
        let iw = (self.x1().min(other.x1()) - self.x.max(other.x)).max(0.0);
        let ih = (self.y1().min(other.y1()) - self.y.max(other.y)).max(0.0);
        let inter = iw * ih;
        let union = self.area() + other.area() - inter;
        if union > 0.0 { inter / union } else { 0.0 }
    }

    pub const fn to_array(self) -> [f32; 4] {
        [self.x, self.y, self.w, self.h]
    }
}

impl From<[f32; 4]> for BBox {
    fn from([x, y, w, h]: [f32; 4]) -> Self {
        Self::new(x, y, w, h)
    }
}

impl From<BBox> for [f32; 4] {
    fn from(b: BBox) -> Self {
        b.to_array()
    }
}

/// One detected object in one frame.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Detection {
    pub class: ObjectClass,
    /// Sigmoid score, 0..1.
    pub score: f32,
    /// Normalised to the source frame.
    #[serde(rename = "box")]
    pub bbox: BBox,
}

impl Detection {
    pub const fn new(class: ObjectClass, score: f32, bbox: BBox) -> Self {
        Self { class, score, bbox }
    }
}

/// Which execution provider the daemon should use (`ep` in the daemon config).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EpPreference {
    /// `CoreML` where it exists (macOS), CPU elsewhere or when `CoreML` fails.
    #[default]
    Auto,
    /// `CoreML`; still falls back to CPU (and reports the error) when it fails.
    Coreml,
    /// CUDA (`cuda` feature builds on Linux/NVIDIA); the CPU serves until the CUDA session is
    /// built and keeps serving (with the error reported) when it fails.
    Cuda,
    /// CPU only; no accelerated session is ever built.
    Cpu,
}

/// The execution provider running inference right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EpActive {
    Coreml,
    Cuda,
    Cpu,
    /// No detector (model missing or invalid).
    None,
}

impl EpActive {
    /// A GPU or neural-engine provider (`CoreML` or CUDA), which can afford the main-stream
    /// pass.
    pub const fn is_accelerated(self) -> bool {
        matches!(self, Self::Coreml | Self::Cuda)
    }
}

/// Where the `CoreML` session is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoremlState {
    /// Compiling on a background thread; the CPU session serves meanwhile.
    Compiling,
    /// Built and swapped in.
    Ready,
    /// Failed to build or to run; the CPU session stays (see `EpStatus::error`).
    Failed,
    /// Not requested (`ep: cpu`), or not available on this platform with `ep: auto`.
    Off,
}

/// Where the CUDA session is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CudaState {
    /// Being built (and warmed up) on a background thread; the CPU session serves meanwhile.
    Building,
    /// Built and swapped in.
    Ready,
    /// Failed to build or to run, or this build has no CUDA; the CPU session stays (see
    /// `EpStatus::error`).
    Failed,
    /// Not requested (`ep` is not `cuda`).
    Off,
}

/// Execution provider status, reported in `hello` and `health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpStatus {
    pub active: EpActive,
    pub coreml: CoremlState,
    pub cuda: CudaState,
    /// Why `CoreML` or CUDA failed (or why there is no detector).
    pub error: Option<String>,
    /// Wall time from the start of the `CoreML` build to the session being ready to swap in
    /// (session creation plus one warm-up inference), once known.
    pub coreml_start_ms: Option<u64>,
    /// The same for the CUDA session.
    pub cuda_start_ms: Option<u64>,
}

impl EpStatus {
    pub const fn cpu_only() -> Self {
        Self {
            active: EpActive::Cpu,
            coreml: CoremlState::Off,
            cuda: CudaState::Off,
            error: None,
            coreml_start_ms: None,
            cuda_start_ms: None,
        }
    }

    /// No detector at all, with the reason.
    pub fn none(error: impl Into<String>) -> Self {
        Self {
            active: EpActive::None,
            coreml: CoremlState::Off,
            cuda: CudaState::Off,
            error: Some(error.into()),
            coreml_start_ms: None,
            cuda_start_ms: None,
        }
    }
}

/// What a detector is, for `hello` and `health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectorInfo {
    /// Model name, e.g. `rfdetr-n` (the model file stem) or `fake`.
    pub name: String,
    /// Lowercase hex sha256 of the model file (`None` for the fake detector).
    pub sha256: Option<String>,
    /// Input (width, height) the detector expects frames in.
    pub input: (u32, u32),
    pub ep: EpStatus,
}

/// Why a frame could not be analysed. None of these is fatal for the detector: the next frame
/// may succeed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DetectError {
    #[error("frame is {got:?}, the detector expects {expected:?} (width, height)")]
    FrameSize {
        expected: (u32, u32),
        got: (u32, u32),
    },
    #[error("rgb24 frame has {got} bytes, expected {expected}")]
    FrameData { expected: usize, got: usize },
    #[error("inference failed: {0}")]
    Inference(String),
    #[error("unexpected model output: {0}")]
    Output(String),
}

/// An object detector. One instance is owned by the inference thread and shared by every camera
/// (frames are analysed one at a time, batch 1).
pub trait Detector: Send {
    /// The frame size (width, height) `detect` expects; the reader scales to it.
    fn input_size(&self) -> (u32, u32);

    /// Detects objects in one frame. Boxes are normalised to the frame; sorted by score,
    /// highest first.
    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError>;

    fn info(&self) -> DetectorInfo;

    /// Applies a pending execution provider change (the `CoreML` or CUDA hot-swap) without waiting for
    /// a frame, so health is current while every camera is paused. `detect` does the same at
    /// each frame boundary. Returns true when the info changed.
    fn poll_ep(&mut self) -> bool {
        false
    }
}

/// Checks that `frame` has the detector's input size.
pub fn check_frame_size(frame: &Rgb24Frame<'_>, expected: (u32, u32)) -> Result<(), DetectError> {
    if frame.size() == expected {
        Ok(())
    } else {
        Err(DetectError::FrameSize {
            expected,
            got: frame.size(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-6
    }

    #[test]
    fn frame_checks_its_length() {
        let data = vec![0u8; 4 * 2 * 3];
        let frame = Rgb24Frame::new(4, 2, &data).unwrap();
        assert_eq!(frame.size(), (4, 2));
        assert_eq!(frame.data().len(), 24);
        assert_eq!(
            Rgb24Frame::new(4, 3, &data),
            Err(DetectError::FrameData {
                expected: 36,
                got: 24
            })
        );
        assert!(check_frame_size(&frame, (4, 2)).is_ok());
        assert_eq!(
            check_frame_size(&frame, (384, 384)),
            Err(DetectError::FrameSize {
                expected: (384, 384),
                got: (4, 2)
            })
        );
    }

    #[test]
    fn bbox_geometry() {
        let b = BBox::from_centre(0.5, 0.5, 0.2, 0.4);
        assert!(close(b.x, 0.4) && close(b.y, 0.3) && close(b.x1(), 0.6) && close(b.y1(), 0.7));
        assert!(close(b.area(), 0.08));
        let (bx, by) = b.bottom_centre();
        assert!(close(bx, 0.5) && close(by, 0.7));
        let (cx, cy) = b.centre();
        assert!(close(cx, 0.5) && close(cy, 0.5));
    }

    #[test]
    fn iou_of_identical_disjoint_and_half_overlapping_boxes() {
        let a = BBox::new(0.0, 0.0, 0.2, 0.2);
        assert!(close(a.iou(&a), 1.0));
        assert!(close(a.iou(&BBox::new(0.5, 0.5, 0.1, 0.1)), 0.0));
        // Shifted by half its width: intersection 0.02, union 0.06.
        let b = BBox::new(0.1, 0.0, 0.2, 0.2);
        assert!(close(a.iou(&b), 1.0 / 3.0));
        assert!(close(a.iou(&BBox::default()), 0.0));
    }

    #[test]
    fn clamped_keeps_the_part_inside_the_frame() {
        let b = BBox::new(-0.1, 0.9, 0.3, 0.3).clamped();
        assert!(close(b.x, 0.0) && close(b.y, 0.9) && close(b.w, 0.2) && close(b.h, 0.1));
        let outside = BBox::new(1.2, 0.0, 0.1, 0.1).clamped();
        assert!(close(outside.area(), 0.0));
    }

    #[test]
    fn detection_serialises_box_as_array() {
        let d = Detection::new(ObjectClass::Dog, 0.5, BBox::new(0.25, 0.5, 0.125, 0.25));
        let json = serde_json::to_string(&d).unwrap();
        assert_eq!(
            json,
            r#"{"class":"dog","score":0.5,"box":[0.25,0.5,0.125,0.25]}"#
        );
        assert_eq!(serde_json::from_str::<Detection>(&json).unwrap(), d);
    }

    #[test]
    fn ep_enums_serialise_lowercase() {
        assert_eq!(
            serde_json::to_string(&EpPreference::Coreml).unwrap(),
            "\"coreml\""
        );
        assert_eq!(
            serde_json::from_str::<EpPreference>("\"auto\"").unwrap(),
            EpPreference::Auto
        );
        let status = EpStatus::cpu_only();
        assert_eq!(
            serde_json::to_string(&status).unwrap(),
            r#"{"active":"cpu","coreml":"off","cuda":"off","error":null,"coremlStartMs":null,"cudaStartMs":null}"#
        );
        assert_eq!(
            serde_json::from_str::<EpPreference>("\"cuda\"").unwrap(),
            EpPreference::Cuda
        );
        assert_eq!(serde_json::to_string(&EpActive::Cuda).unwrap(), "\"cuda\"");
        assert!(EpActive::Cuda.is_accelerated() && EpActive::Coreml.is_accelerated());
        assert!(!EpActive::Cpu.is_accelerated() && !EpActive::None.is_accelerated());
    }
}
