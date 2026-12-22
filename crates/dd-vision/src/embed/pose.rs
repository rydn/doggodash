//! Pose keypoints (phase 6): `RTMPose-m` trained on AP-10K through ort ([`RtmPose`]), or the
//! model-free [`FakePose`] for tests, on a top-down crop of a track's box.
//!
//! [`pose_crop`] cuts a square around the box (its longer side x [`POSE_PADDING`], centred on the
//! box, the part outside the frame black like mmpose's affine warp) and resizes it to
//! [`POSE_SIZE`]². The estimator returns [`POSE_KEYPOINTS`] `[x, y, score]` in model-input pixels
//! and [`PoseCrop::to_frame`] maps them back to coordinates normalised to the frame.
//!
//! Model contract (`models/MODELS.md`, `tools/export-rtmpose`): input `input` f32
//! `[1, 3, 256, 256]` (RGB, `(v - mean) / std` on 0..255, NCHW), outputs `simcc_x` and `simcc_y`
//! f32 `[1, 17, 512]` (`SimCC` logits, split ratio 2). Decode as mmpose's `get_simcc_maximum`:
//! `x = argmax / 2`, `y = argmax / 2`, `score = min(max_x, max_y)`, a score `<= 0` is invalid.
//!
//! Owned by the daemon's `dd-embed` thread, which runs it after the embedder on the same crop.

use std::path::PathBuf;

use ort::session::Session;
use ort::value::TensorRef;

use super::EmbedError;
use crate::detector::{BBox, EpActive, Rgb24Frame};
use crate::session::{Ep, LoadError, SessionOptions, build_session, verify_model};
use crate::tiling::{Rect, Resampler};

/// Side of the square crop the pose model takes.
pub const POSE_SIZE: u32 = 256;
/// Bytes of one pose input: [`POSE_SIZE`]² rgb24.
pub const POSE_INPUT_LEN: usize = POSE_SIZE as usize * POSE_SIZE as usize * 3;
/// AP-10K keypoints: left eye, right eye, nose, neck, tail root, left shoulder, elbow, front paw,
/// right shoulder, elbow, front paw, left hip, knee, back paw, right hip, knee, back paw.
pub const POSE_KEYPOINTS: usize = 17;
/// `SimCC` bins per axis (`POSE_SIZE` x [`SIMCC_SPLIT_RATIO`]).
pub const SIMCC_BINS: usize = 512;
/// `SimCC` bins per input pixel.
pub const SIMCC_SPLIT_RATIO: f32 = 2.0;
/// The crop's side is the box's longer side times this (mmpose's top-down padding).
pub const POSE_PADDING: f32 = 1.25;
/// Per-channel mean and std on 0..255 (`ImageNet`'s, as mmpose writes them).
pub const POSE_MEAN: [f32; 3] = [123.675, 116.28, 103.53];
pub const POSE_STD: [f32; 3] = [58.395, 57.12, 57.375];
/// Fill of the crop outside the frame (mmpose's warp border).
pub const POSE_PAD_RGB: [u8; 3] = [0, 0, 0];
/// The name the `RTMPose` estimator reports.
pub const RTMPOSE_NAME: &str = "rtmpose-m-ap10k";
/// Name and "sha256" of [`FakePose`].
pub const FAKE_POSE_NAME: &str = "fake";
/// The input and outputs the contract requires.
pub const INPUT_NAME: &str = "input";
pub const OUTPUT_SIMCC_X: &str = "simcc_x";
pub const OUTPUT_SIMCC_Y: &str = "simcc_y";

/// `[x, y, score]` per keypoint, AP-10K order.
pub type Keypoints = [[f32; 3]; POSE_KEYPOINTS];

/// What a pose estimator is, for `hello.poseModel` and every pose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PoseInfo {
    /// [`RTMPOSE_NAME`] or [`FAKE_POSE_NAME`].
    pub name: String,
    /// Lowercase hex sha256 of the model file; [`FAKE_POSE_NAME`] for the fake.
    pub sha256: String,
    pub ep: EpActive,
    /// Why the configured accelerated provider is not used, when pose fell back to the CPU.
    pub ep_error: Option<String>,
}

/// A pose estimator. Owned by one thread; one crop at a time.
pub trait PoseEstimator: Send {
    /// Keypoints of one [`POSE_SIZE`]² rgb24 crop (see [`pose_crop`]) in model-input pixels;
    /// an invalid keypoint is `[-1, -1, score]` with `score <= 0`.
    fn estimate(&mut self, rgb: &[u8]) -> Result<Keypoints, EmbedError>;

    fn info(&self) -> PoseInfo;
}

/// Checks the length of a pose input.
pub fn check_pose_input(rgb: &[u8]) -> Result<(), EmbedError> {
    if rgb.len() == POSE_INPUT_LEN {
        Ok(())
    } else {
        Err(EmbedError::Size {
            expected: POSE_INPUT_LEN,
            got: rgb.len(),
        })
    }
}

/// Where a pose crop lies in its frame: the square `[x0, y0, side]` in frame pixels (it may
/// reach outside the frame) and the frame's size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PoseCrop {
    pub x0: f32,
    pub y0: f32,
    pub side: f32,
    pub frame: (u32, u32),
}

impl PoseCrop {
    /// A keypoint in model-input pixels as `[x, y, score]` normalised to the frame: `x`, `y`
    /// clamped to `0..=1`, `score` to `0..=1`. An invalid keypoint (score `<= 0`, or not finite)
    /// is `[0, 0, 0]`.
    pub fn to_frame(&self, kp: [f32; 3]) -> [f32; 3] {
        let [x, y, score] = kp;
        if !(score.is_finite() && score > 0.0 && x.is_finite() && y.is_finite()) {
            return [0.0, 0.0, 0.0];
        }
        let scale = self.side / POSE_SIZE as f32;
        let (fw, fh) = (self.frame.0.max(1) as f32, self.frame.1.max(1) as f32);
        [
            ((self.x0 + x * scale) / fw).clamp(0.0, 1.0),
            ((self.y0 + y * scale) / fh).clamp(0.0, 1.0),
            score.min(1.0),
        ]
    }

    /// Every keypoint through [`PoseCrop::to_frame`].
    pub fn keypoints_to_frame(&self, kps: &Keypoints) -> Keypoints {
        kps.map(|kp| self.to_frame(kp))
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to 0..=len
fn clamp_px(v: f32, len: u32) -> u32 {
    if v.is_finite() {
        (v.max(0.0) as u32).min(len)
    } else {
        0
    }
}

/// Cuts the top-down pose crop of `bbox` (normalised to `frame`) into `out` ([`POSE_INPUT_LEN`]
/// rgb24): a square of the box's longer side x [`POSE_PADDING`] centred on the box, resized to
/// [`POSE_SIZE`]² (bicubic), [`POSE_PAD_RGB`] where it leaves the frame. Fails when `out` has the
/// wrong length or the box has no pixels in the frame.
pub fn pose_crop(
    frame: &Rgb24Frame<'_>,
    bbox: BBox,
    out: &mut [u8],
    rs: &mut Resampler,
) -> Result<PoseCrop, EmbedError> {
    check_pose_input(out)?;
    let empty = || EmbedError::EmptyCrop(bbox.to_array());
    if !(bbox.x.is_finite() && bbox.y.is_finite() && bbox.w.is_finite() && bbox.h.is_finite()) {
        return Err(empty());
    }
    let (fw, fh) = frame.size();
    let (fwf, fhf) = (fw as f32, fh as f32);
    let (bw, bh) = (bbox.w * fwf, bbox.h * fhf);
    if bw <= 0.0 || bh <= 0.0 {
        return Err(empty());
    }
    let side = bw.max(bh) * POSE_PADDING;
    let (cx, cy) = (bbox.x * fwf + bw / 2.0, bbox.y * fhf + bh / 2.0);
    let crop = PoseCrop {
        x0: cx - side / 2.0,
        y0: cy - side / 2.0,
        side,
        frame: (fw, fh),
    };
    // The part of the square inside the frame, in whole frame pixels.
    let fx0 = clamp_px(crop.x0.floor(), fw);
    let fy0 = clamp_px(crop.y0.floor(), fh);
    let fx1 = clamp_px((crop.x0 + side).ceil(), fw);
    let fy1 = clamp_px((crop.y0 + side).ceil(), fh);
    if fx1 <= fx0 || fy1 <= fy0 {
        return Err(empty());
    }
    // ... and where it lands in the output.
    let scale = POSE_SIZE as f32 / side;
    let to_out = |v: u32, origin: f32| clamp_px(((v as f32 - origin) * scale).round(), POSE_SIZE);
    let (ox0, oy0) = (to_out(fx0, crop.x0), to_out(fy0, crop.y0));
    let ox1 = to_out(fx1, crop.x0).max(ox0 + 1).min(POSE_SIZE);
    let oy1 = to_out(fy1, crop.y0).max(oy0 + 1).min(POSE_SIZE);
    if ox1 <= ox0 || oy1 <= oy0 {
        return Err(empty());
    }
    let (rw, rh) = (ox1 - ox0, oy1 - oy0);
    let mut resized = Vec::with_capacity(rw as usize * rh as usize * 3);
    rs.crop_resize(
        frame,
        Rect::new(fx0, fy0, fx1 - fx0, fy1 - fy0),
        (rw, rh),
        &mut resized,
    )
    .map_err(|_| empty())?;

    for p in out.as_chunks_mut::<3>().0 {
        *p = POSE_PAD_RGB;
    }
    let row = rw as usize * 3;
    let stride = POSE_SIZE as usize * 3;
    for (y, src) in resized.chunks_exact(row).enumerate() {
        let start = (oy0 as usize + y) * stride + ox0 as usize * 3;
        out[start..start + row].copy_from_slice(src);
    }
    Ok(crop)
}

/// mmpose's `SimCC` decode of one crop: `simcc_x`, `simcc_y` are [`POSE_KEYPOINTS`] rows of
/// [`SIMCC_BINS`] logits. Per keypoint `[argmax_x / 2, argmax_y / 2, min(max_x, max_y)]` in
/// model-input pixels (the first maximum wins a tie, like numpy); `[-1, -1, score]` when the
/// score is `<= 0`.
pub fn decode_simcc(simcc_x: &[f32], simcc_y: &[f32]) -> Result<Keypoints, EmbedError> {
    let want = POSE_KEYPOINTS * SIMCC_BINS;
    if simcc_x.len() != want || simcc_y.len() != want {
        return Err(EmbedError::Contract(format!(
            "simcc outputs have {} and {} values, expected {want}",
            simcc_x.len(),
            simcc_y.len()
        )));
    }
    let argmax = |row: &[f32]| -> (usize, f32) {
        let mut best = (0, row[0]);
        for (i, &v) in row.iter().enumerate().skip(1) {
            if v > best.1 {
                best = (i, v);
            }
        }
        best
    };
    let mut out = [[0f32; 3]; POSE_KEYPOINTS];
    for (k, kp) in out.iter_mut().enumerate() {
        let (ix, mx) = argmax(&simcc_x[k * SIMCC_BINS..][..SIMCC_BINS]);
        let (iy, my) = argmax(&simcc_y[k * SIMCC_BINS..][..SIMCC_BINS]);
        let score = mx.min(my);
        #[allow(clippy::cast_precision_loss)] // bins < 512
        let (x, y) = (ix as f32 / SIMCC_SPLIT_RATIO, iy as f32 / SIMCC_SPLIT_RATIO);
        *kp = if score > 0.0 {
            [x, y, score]
        } else {
            [-1.0, -1.0, score]
        };
    }
    Ok(out)
}

/// Where the model is and how to run it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtmPoseConfig {
    pub model_path: PathBuf,
    /// Expected lowercase hex sha256 of the model file (checked before anything is built).
    pub sha256: String,
    /// [`Ep::Cpu`] by default; with [`Ep::Coreml`] a failure to build falls back to the CPU.
    pub ep: Ep,
    /// One intra-op thread by default (poses run at the embedder's capped rate).
    pub session: SessionOptions,
}

impl RtmPoseConfig {
    pub fn new(model_path: impl Into<PathBuf>, sha256: impl Into<String>) -> Self {
        Self {
            model_path: model_path.into(),
            sha256: sha256.into(),
            ep: Ep::Cpu,
            session: SessionOptions { intra_threads: 1 },
        }
    }
}

/// `RTMPose-m` AP-10K through ort. See the module docs.
pub struct RtmPose {
    session: Session,
    input_name: String,
    lut: [[f32; 256]; 3],
    buf: Vec<f32>,
    info: PoseInfo,
}

impl std::fmt::Debug for RtmPose {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RtmPose")
            .field("input_name", &self.input_name)
            .field("info", &self.info)
            .finish_non_exhaustive()
    }
}

/// The input name, after checking the input and output shapes against the contract.
fn check_contract(session: &Session) -> Result<String, LoadError> {
    let input = session
        .inputs()
        .first()
        .ok_or_else(|| LoadError::Contract("the model has no inputs".to_owned()))?;
    let side = i64::from(POSE_SIZE);
    match input.dtype().tensor_shape().map(|s| -> &[i64] { s }) {
        Some([1, 3, h, w]) if *h == side && *w == side => {}
        other => {
            return Err(LoadError::Contract(format!(
                "expected a [1, 3, {side}, {side}] input, got {other:?}"
            )));
        }
    }
    let (k, bins) = (
        i64::try_from(POSE_KEYPOINTS).unwrap_or(i64::MAX),
        i64::try_from(SIMCC_BINS).unwrap_or(i64::MAX),
    );
    for name in [OUTPUT_SIMCC_X, OUTPUT_SIMCC_Y] {
        let output = session
            .outputs()
            .iter()
            .find(|o| o.name() == name)
            .ok_or_else(|| LoadError::Contract(format!("no output named {name:?}")))?;
        match output.dtype().tensor_shape().map(|s| -> &[i64] { s }) {
            Some([b, kk, n]) if *kk == k && *n == bins && (*b == 1 || *b < 0) => {}
            other => {
                return Err(LoadError::Contract(format!(
                    "expected a [1, {POSE_KEYPOINTS}, {SIMCC_BINS}] {name:?} output, got {other:?}"
                )));
            }
        }
    }
    Ok(input.name().to_owned())
}

impl RtmPose {
    /// Verifies the model hash, builds the session on `config.ep` (falling back to the CPU, with
    /// the reason in the info, when `CoreML` or CUDA fails to build or to warm up), checks the contract and runs one warm-up crop.
    pub fn load(config: &RtmPoseConfig) -> Result<Self, LoadError> {
        let sha256 = verify_model(&config.model_path, Some(&config.sha256))?;
        if config.ep == Ep::Cpu {
            return Self::load_on(config, &Ep::Cpu, sha256, None);
        }
        match Self::load_on(config, &config.ep, sha256.clone(), None) {
            Ok(loaded) => Ok(loaded),
            Err(e) => {
                let ep = config.ep.active();
                tracing::warn!(error = %e, ?ep, "RTMPose accelerated session failed; using the CPU");
                Self::load_on(config, &Ep::Cpu, sha256, Some(e.to_string()))
            }
        }
    }

    /// Builds the session on `ep`, checks the contract and runs one warm-up crop.
    fn load_on(
        config: &RtmPoseConfig,
        ep: &Ep,
        sha256: String,
        ep_error: Option<String>,
    ) -> Result<Self, LoadError> {
        let session = build_session(&config.model_path, ep, config.session)?;
        let input_name = check_contract(&session)?;
        let mut lut = [[0f32; 256]; 3];
        for (c, table) in lut.iter_mut().enumerate() {
            for (v, slot) in (0u8..=255).zip(table.iter_mut()) {
                *slot = (f32::from(v) - POSE_MEAN[c]) / POSE_STD[c];
            }
        }
        let mut pose = Self {
            session,
            input_name,
            lut,
            buf: vec![0.0; POSE_INPUT_LEN],
            info: PoseInfo {
                name: RTMPOSE_NAME.to_owned(),
                sha256,
                ep: ep.active(),
                ep_error,
            },
        };
        let blank = POSE_PAD_RGB.repeat(POSE_INPUT_LEN / 3);
        pose.simcc(&blank)
            .map_err(|e| LoadError::Contract(format!("warm-up: {e}")))?;
        Ok(pose)
    }

    /// The raw `simcc_x` and `simcc_y` logits of one crop (each [`POSE_KEYPOINTS`] x
    /// [`SIMCC_BINS`]), for [`decode_simcc`] and the parity test.
    #[allow(clippy::many_single_char_names)] // r, g, b planes and x, y outputs
    pub fn simcc(&mut self, rgb: &[u8]) -> Result<(Vec<f32>, Vec<f32>), EmbedError> {
        check_pose_input(rgb)?;
        let plane = POSE_INPUT_LEN / 3;
        let (r, rest) = self.buf.split_at_mut(plane);
        let (g, b) = rest.split_at_mut(plane);
        let [lr, lg, lb] = &self.lut;
        for (i, &[pr, pg, pb]) in rgb.as_chunks::<3>().0.iter().enumerate() {
            r[i] = lr[usize::from(pr)];
            g[i] = lg[usize::from(pg)];
            b[i] = lb[usize::from(pb)];
        }
        let side = POSE_SIZE as usize;
        let run = |e: ort::Error| EmbedError::Run(e.to_string());
        let tensor = TensorRef::from_array_view(([1usize, 3, side, side], self.buf.as_slice()))
            .map_err(run)?;
        let outputs = self
            .session
            .run(ort::inputs![self.input_name.as_str() => tensor])
            .map_err(run)?;
        let get = |name: &str| -> Result<Vec<f32>, EmbedError> {
            let (_, values) = outputs
                .get(name)
                .ok_or_else(|| EmbedError::Contract(format!("no output named {name:?}")))?
                .try_extract_tensor::<f32>()
                .map_err(|e| EmbedError::Contract(e.to_string()))?;
            if values.len() != POSE_KEYPOINTS * SIMCC_BINS {
                return Err(EmbedError::Contract(format!(
                    "{name} has {} values, expected {}",
                    values.len(),
                    POSE_KEYPOINTS * SIMCC_BINS
                )));
            }
            if values.iter().any(|v| !v.is_finite()) {
                return Err(EmbedError::Run(format!("non-finite {name}")));
            }
            Ok(values.to_vec())
        };
        let x = get(OUTPUT_SIMCC_X)?;
        let y = get(OUTPUT_SIMCC_Y)?;
        Ok((x, y))
    }
}

impl PoseEstimator for RtmPose {
    fn estimate(&mut self, rgb: &[u8]) -> Result<Keypoints, EmbedError> {
        let (x, y) = self.simcc(rgb)?;
        decode_simcc(&x, &y)
    }

    fn info(&self) -> PoseInfo {
        self.info.clone()
    }
}

/// Keypoints of a dog standing side-on, facing right, in a pose crop of its box (model-input
/// pixels; the box fills the middle 80 % of the longer side).
const FAKE_TEMPLATE: [[f32; 2]; POSE_KEYPOINTS] = [
    [196.0, 84.0],  // left eye
    [188.0, 86.0],  // right eye
    [212.0, 98.0],  // nose
    [168.0, 104.0], // neck
    [60.0, 112.0],  // tail root
    [156.0, 128.0], // left shoulder
    [154.0, 156.0], // left elbow
    [152.0, 196.0], // left front paw
    [148.0, 128.0], // right shoulder
    [146.0, 158.0], // right elbow
    [144.0, 198.0], // right front paw
    [80.0, 124.0],  // left hip
    [82.0, 160.0],  // left knee
    [80.0, 196.0],  // left back paw
    [72.0, 124.0],  // right hip
    [74.0, 162.0],  // right knee
    [72.0, 198.0],  // right back paw
];

/// A deterministic, model-free pose estimator for tests and the fake camera: the same template
/// keypoints in every crop (so in the frame they follow the box's geometry), each scored by the
/// crop's brightness around it (0.05..=0.95), so a black crop scores low.
#[derive(Debug, Clone, Default)]
pub struct FakePose {
    estimated: u64,
}

impl FakePose {
    pub fn new() -> Self {
        Self::default()
    }

    /// Crops estimated so far.
    pub const fn estimated(&self) -> u64 {
        self.estimated
    }
}

impl PoseEstimator for FakePose {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // template is in range
    fn estimate(&mut self, rgb: &[u8]) -> Result<Keypoints, EmbedError> {
        check_pose_input(rgb)?;
        let side = POSE_SIZE as usize;
        let mut out = [[0f32; 3]; POSE_KEYPOINTS];
        for (kp, [x, y]) in out.iter_mut().zip(FAKE_TEMPLATE) {
            let p =
                &rgb[((y as usize).min(side - 1) * side + (x as usize).min(side - 1)) * 3..][..3];
            let luma = 0.299 * f32::from(p[0]) + 0.587 * f32::from(p[1]) + 0.114 * f32::from(p[2]);
            *kp = [x, y, (luma / 255.0).clamp(0.05, 0.95)];
        }
        self.estimated += 1;
        Ok(out)
    }

    fn info(&self) -> PoseInfo {
        PoseInfo {
            name: FAKE_POSE_NAME.to_owned(),
            sha256: FAKE_POSE_NAME.to_owned(),
            ep: EpActive::Cpu,
            ep_error: None,
        }
    }
}

#[cfg(test)]
#[allow(clippy::many_single_char_names)] // w, h, x, y, b in geometry tests
mod tests {
    use super::*;

    fn frame(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        rgb.repeat(w as usize * h as usize)
    }

    #[test]
    fn decode_takes_the_first_maximum_and_the_smaller_peak() {
        let mut x = vec![0.0f32; POSE_KEYPOINTS * SIMCC_BINS];
        let mut y = x.clone();
        x[10] = 0.5;
        x[11] = 0.5; // a tie: the first wins
        y[300] = 0.25;
        // Keypoint 1: every logit negative, so invalid.
        for v in &mut x[SIMCC_BINS..2 * SIMCC_BINS] {
            *v = -1.0;
        }
        let kps = decode_simcc(&x, &y).unwrap();
        assert_eq!(kps[0], [5.0, 150.0, 0.25]);
        assert_eq!(kps[1], [-1.0, -1.0, -1.0]);
        // Zeros everywhere: score 0 is invalid too.
        assert_eq!(kps[2], [-1.0, -1.0, 0.0]);
        assert!(decode_simcc(&x[1..], &y).is_err());
    }

    #[test]
    fn a_box_maps_to_a_padded_square_and_back() {
        let (w, h) = (640u32, 360u32);
        let data = frame(w, h, [200, 200, 200]);
        let f = Rgb24Frame::new(w, h, &data).unwrap();
        let mut out = vec![1u8; POSE_INPUT_LEN];
        // 128 x 64 px box at (256, 148): side 160, centred on (320, 180).
        let b = BBox::new(256.0 / 640.0, 148.0 / 360.0, 128.0 / 640.0, 64.0 / 360.0);
        let c = pose_crop(&f, b, &mut out, &mut Resampler::new()).unwrap();
        assert!((c.side - 160.0).abs() < 1e-3);
        assert!((c.x0 - 240.0).abs() < 1e-3 && (c.y0 - 100.0).abs() < 1e-3);
        // All inside the frame: no padding.
        assert!(out.iter().all(|&v| v == 200));
        // The crop's centre is the box's centre; its corners the square's.
        let centre = c.to_frame([128.0, 128.0, 0.5]);
        assert!((centre[0] - 0.5).abs() < 1e-4 && (centre[1] - 0.5).abs() < 1e-4);
        assert!((centre[2] - 0.5).abs() < f32::EPSILON);
        let corner = c.to_frame([0.0, 0.0, 2.0]);
        assert!((corner[0] - 240.0 / 640.0).abs() < 1e-4);
        assert!((corner[1] - 100.0 / 360.0).abs() < 1e-4);
        assert!((corner[2] - 1.0).abs() < f32::EPSILON, "score clamped");
        assert_eq!(c.to_frame([-1.0, -1.0, -0.2]), [0.0, 0.0, 0.0]);
    }

    #[test]
    fn the_part_outside_the_frame_is_black() {
        let (w, h) = (320u32, 240u32);
        let data = frame(w, h, [90, 90, 90]);
        let f = Rgb24Frame::new(w, h, &data).unwrap();
        let mut out = vec![1u8; POSE_INPUT_LEN];
        // A box at the top-left corner: the square reaches out of the frame up and left.
        let b = BBox::new(0.0, 0.0, 0.25, 0.25);
        let c = pose_crop(&f, b, &mut out, &mut Resampler::new()).unwrap();
        assert!(c.x0 < 0.0 && c.y0 < 0.0);
        assert_eq!(&out[..3], &POSE_PAD_RGB);
        let last = POSE_INPUT_LEN - 3;
        assert_eq!(&out[last..], &[90, 90, 90]);
        // Keypoints in the padding clamp onto the frame.
        assert_eq!(c.to_frame([0.0, 0.0, 0.9])[..2], [0.0, 0.0]);
        // Nothing inside the frame.
        let off = BBox::new(2.0, 2.0, 0.1, 0.1);
        assert!(pose_crop(&f, off, &mut out, &mut Resampler::new()).is_err());
        let nan = BBox::new(f32::NAN, 0.0, 0.1, 0.1);
        assert!(pose_crop(&f, nan, &mut out, &mut Resampler::new()).is_err());
        assert!(pose_crop(&f, b, &mut out[1..], &mut Resampler::new()).is_err());
    }

    #[test]
    fn the_fake_is_deterministic_and_scores_by_brightness() {
        let mut p = FakePose::new();
        let bright = [255u8, 255, 255].repeat(POSE_INPUT_LEN / 3);
        let dark = POSE_PAD_RGB.repeat(POSE_INPUT_LEN / 3);
        let a = p.estimate(&bright).unwrap();
        assert_eq!(a, p.estimate(&bright).unwrap());
        assert!(a.iter().all(|k| (k[2] - 0.95).abs() < 1e-6));
        let d = p.estimate(&dark).unwrap();
        assert!(d.iter().all(|k| (k[2] - 0.05).abs() < 1e-6));
        assert_eq!(p.estimated(), 3);
        assert_eq!(p.info().name, FAKE_POSE_NAME);
        assert!(p.estimate(&bright[3..]).is_err());
    }

    #[test]
    fn missing_or_wrong_models_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let missing = RtmPoseConfig::new(dir.path().join("nope.onnx"), "00");
        assert!(matches!(
            RtmPose::load(&missing),
            Err(LoadError::ModelMissing(_))
        ));
        let path = dir.path().join("garbage.onnx");
        std::fs::write(&path, b"abc").unwrap();
        assert!(matches!(
            RtmPose::load(&RtmPoseConfig::new(&path, "00")),
            Err(LoadError::HashMismatch { .. })
        ));
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(matches!(
            RtmPose::load(&RtmPoseConfig::new(&path, abc)),
            Err(LoadError::Session(_))
        ));
    }
}
