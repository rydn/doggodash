//! Crop embeddings for dog identity (phase 4): a letterboxed 224 x 224 crop of a track's box
//! goes through `DINOv2-S` ([`Dinov2Embedder`], ort) or the model-free [`FakeEmbedder`] and comes
//! out as an L2-normalised [`EMBED_DIM`] vector. Also here: the day / IR [`lighting`] of a frame,
//! the crop JPEG, the optional posture head, the pose keypoints ([`pose`]) and the wire format
//! of a vector.
//!
//! The embedder is owned by one thread (the daemon's `dd-embed`) and fed one crop at a time.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};

use crate::detector::EpActive;
use crate::session::LoadError;

pub mod behaviour;
pub mod crop;
pub mod dinov2;
pub mod fake;
pub mod lighting;
pub mod pose;
pub mod posture;

pub use crop::{CropGeom, JPEG_QUALITY, PAD_RGB, encode_jpeg, letterbox};
pub use dinov2::{Dinov2Config, Dinov2Embedder};
pub use fake::FakeEmbedder;
pub use lighting::{IR_CHROMA_MAX, Lighting, lighting, mean_chroma};
pub use pose::{
    FakePose, Keypoints, POSE_INPUT_LEN, POSE_KEYPOINTS, POSE_SIZE, PoseCrop, PoseEstimator,
    PoseInfo, RtmPose, RtmPoseConfig, decode_simcc, pose_crop,
};
pub use posture::{POSTURE_CLASSES, PostureConfig, PostureError, PostureHead, PostureHeadInfo};

/// Side of the square crop every embedder takes.
pub const EMBED_SIZE: u32 = 224;
/// Length of an embedding (`DINOv2-S`'s CLS width; the fake embedder matches it).
pub const EMBED_DIM: usize = 384;
/// Bytes of one embedder input: `EMBED_SIZE` x `EMBED_SIZE` rgb24.
pub const EMBED_INPUT_LEN: usize = EMBED_SIZE as usize * EMBED_SIZE as usize * 3;

/// Why a crop could not be cut or embedded. None is fatal: the next crop may succeed.
#[derive(Debug, thiserror::Error)]
pub enum EmbedError {
    #[error("embedder input has {got} bytes, expected {expected}")]
    Size { expected: usize, got: usize },
    #[error("box {0:?} has no pixels inside the frame")]
    EmptyCrop([f32; 4]),
    #[error("unexpected model output: {0}")]
    Contract(String),
    #[error("inference failed: {0}")]
    Run(String),
    #[error("encoding the crop JPEG: {0}")]
    Jpeg(String),
    #[error(transparent)]
    Load(#[from] LoadError),
}

/// What an embedder is, for `hello.embedModel` and every `track.embedding`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedderInfo {
    /// `dinov2-s` or `fake`.
    pub name: String,
    /// Lowercase hex sha256 of the model file; `fake` for the fake embedder. A gallery or
    /// posture head built from another model's vectors is refused by it.
    pub sha256: String,
    pub dim: usize,
    pub ep: EpActive,
    /// Why the configured accelerated provider (`CoreML`, CUDA) is not used, when the
    /// embedder fell back to the CPU.
    #[serde(default)]
    pub ep_error: Option<String>,
}

/// A crop embedder. Owned by one thread; one crop at a time.
pub trait Embedder: Send {
    /// Embeds one [`EMBED_SIZE`] x [`EMBED_SIZE`] rgb24 crop (see [`letterbox`]); returns an
    /// L2-normalised vector of [`EmbedderInfo::dim`] values.
    fn embed(&mut self, rgb: &[u8]) -> Result<Vec<f32>, EmbedError>;

    fn info(&self) -> EmbedderInfo;
}

/// Checks the length of an embedder input.
pub fn check_input(rgb: &[u8]) -> Result<(), EmbedError> {
    if rgb.len() == EMBED_INPUT_LEN {
        Ok(())
    } else {
        Err(EmbedError::Size {
            expected: EMBED_INPUT_LEN,
            got: rgb.len(),
        })
    }
}

/// Scales `v` to unit length in place. A zero (or non-finite) vector is left as zeros, so it
/// matches nothing instead of poisoning a centroid with NaN.
pub fn l2_normalise(v: &mut [f32]) {
    let norm = v
        .iter()
        .map(|x| f64::from(*x) * f64::from(*x))
        .sum::<f64>()
        .sqrt();
    if norm.is_finite() && norm > 0.0 {
        for x in v.iter_mut() {
            #[allow(clippy::cast_possible_truncation)] // back to f32 after an f64 division
            let scaled = (f64::from(*x) / norm) as f32;
            *x = scaled;
        }
    } else {
        v.fill(0.0);
    }
}

/// Cosine similarity of two vectors (0 when either is zero or the lengths differ).
pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    let (mut dot, mut na, mut nb) = (0f64, 0f64, 0f64);
    for (&x, &y) in a.iter().zip(b) {
        let (x, y) = (f64::from(x), f64::from(y));
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na > 0.0 && nb > 0.0 {
        #[allow(clippy::cast_possible_truncation)]
        let c = (dot / (na.sqrt() * nb.sqrt())) as f32;
        c
    } else {
        0.0
    }
}

/// The protocol's vector format (`track.embedding.vector`): standard padded base64 of the
/// values as little-endian f32.
pub fn encode_vector(v: &[f32]) -> String {
    let bytes: Vec<u8> = v.iter().flat_map(|x| x.to_le_bytes()).collect();
    STANDARD.encode(bytes)
}

/// The inverse of [`encode_vector`]; `None` when the text is not base64 or not whole f32s.
pub fn decode_vector(text: &str) -> Option<Vec<f32>> {
    let bytes = STANDARD.decode(text).ok()?;
    let (chunks, rest) = bytes.as_chunks::<4>();
    rest.is_empty()
        .then(|| chunks.iter().map(|c| f32::from_le_bytes(*c)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn l2_normalise_scales_to_unit_length_and_zeroes_degenerate_vectors() {
        let mut v = [3.0, 4.0];
        l2_normalise(&mut v);
        assert!((v[0] - 0.6).abs() < 1e-6 && (v[1] - 0.8).abs() < 1e-6);
        let mut zero = [0.0f32; 3];
        l2_normalise(&mut zero);
        assert_eq!(zero, [0.0; 3]);
        let mut bad = [f32::NAN, 1.0];
        l2_normalise(&mut bad);
        assert_eq!(bad, [0.0, 0.0]);
    }

    #[test]
    fn cosine_of_parallel_orthogonal_and_mismatched_vectors() {
        assert!((cosine(&[1.0, 2.0], &[2.0, 4.0]) - 1.0).abs() < 1e-6);
        assert!(cosine(&[1.0, 0.0], &[0.0, 1.0]).abs() < 1e-6);
        assert!((cosine(&[1.0, 0.0], &[-1.0, 0.0]) + 1.0).abs() < 1e-6);
        assert!(cosine(&[1.0], &[1.0, 0.0]).abs() < f32::EPSILON);
        assert!(cosine(&[0.0, 0.0], &[1.0, 0.0]).abs() < f32::EPSILON);
    }

    #[test]
    fn vectors_round_trip_through_base64() {
        let v: Vec<f32> = (0..EMBED_DIM).map(|i| (i as f32 - 191.5) / 384.0).collect();
        let text = encode_vector(&v);
        // Standard padded base64: 4 characters per 3 bytes, rounded up.
        assert_eq!(text.len(), (EMBED_DIM * 4).div_ceil(3) * 4);
        assert_eq!(decode_vector(&text).unwrap(), v);
        assert_eq!(encode_vector(&[1.0]), "AACAPw==");
        assert_eq!(decode_vector("AACAPw==").unwrap(), [1.0]);
        // Not base64, and 3 bytes (not a whole f32).
        assert!(decode_vector("not base64!").is_none());
        assert!(decode_vector("AAAA").is_none());
    }

    #[test]
    fn input_length_is_checked() {
        assert!(check_input(&vec![0; EMBED_INPUT_LEN]).is_ok());
        assert!(matches!(
            check_input(&[0; 3]),
            Err(EmbedError::Size {
                expected: EMBED_INPUT_LEN,
                got: 3
            })
        ));
    }
}
