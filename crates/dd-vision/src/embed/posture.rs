//! The optional posture head: a softmax linear layer over the crop embedding, trained offline
//! by `tools/posture-head` on the user's posture labels and stored as JSON (sha256 checked):
//! ```text
//! {"version":1,"embedding":"dinov2-s","embeddingSha256":"…","classes":["lying","sitting","standing","other"],
//!  "weights":[[384 f32] x 4],"bias":[4],"trainedOn":{"crops":N,"date":"…"}}
//! ```
//! A head trained on another model's embeddings is refused: it would be meaningless.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::EmbedderInfo;

/// The only head file version this build reads.
pub const POSTURE_VERSION: u32 = 1;
/// The classes, in the order of [`PostureHead::predict`]'s output.
pub const POSTURE_CLASSES: [&str; 4] = ["lying", "sitting", "standing", "other"];

/// Why a posture head was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("posture head: {0}")]
pub struct PostureError(pub String);

/// Where the head is and what its sha256 must be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostureConfig {
    pub path: PathBuf,
    pub sha256: String,
}

/// What is loaded, for `hello.embedModel.postureHead`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostureHeadInfo {
    pub version: u32,
    /// Lowercase hex sha256 of the head file.
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadFile {
    version: u32,
    embedding: String,
    embedding_sha256: String,
    classes: Vec<String>,
    weights: Vec<Vec<f32>>,
    bias: Vec<f32>,
}

/// A loaded posture head.
#[derive(Debug, Clone)]
pub struct PostureHead {
    weights: Vec<Vec<f32>>,
    bias: Vec<f32>,
    info: PostureHeadInfo,
}

impl PostureHead {
    /// Reads, hash-checks and validates the head against the loaded `embedder`.
    pub fn load(config: &PostureConfig, embedder: &EmbedderInfo) -> Result<Self, PostureError> {
        let bytes = std::fs::read(&config.path)
            .map_err(|e| PostureError(format!("reading {}: {e}", config.path.display())))?;
        let actual = format!("{:x}", Sha256::digest(&bytes));
        if !config.sha256.trim().eq_ignore_ascii_case(&actual) {
            return Err(PostureError(format!(
                "hash mismatch: expected {}, got {actual}",
                config.sha256.trim().to_ascii_lowercase()
            )));
        }
        Self::from_json(&bytes, &actual, embedder)
    }

    /// Parses and validates head JSON whose own sha256 is `sha256`.
    pub fn from_json(
        bytes: &[u8],
        sha256: &str,
        embedder: &EmbedderInfo,
    ) -> Result<Self, PostureError> {
        let fail = |m: String| Err(PostureError(m));
        let file: HeadFile =
            serde_json::from_slice(bytes).map_err(|e| PostureError(format!("parsing: {e}")))?;
        if file.version != POSTURE_VERSION {
            return fail(format!(
                "version {} is not supported (expected {POSTURE_VERSION})",
                file.version
            ));
        }
        if file.embedding != embedder.name
            || !file.embedding_sha256.eq_ignore_ascii_case(&embedder.sha256)
        {
            return fail(format!(
                "trained on {} embeddings of model {}, but the embedder is {} {}",
                file.embedding, file.embedding_sha256, embedder.name, embedder.sha256
            ));
        }
        if file.classes != POSTURE_CLASSES {
            return fail(format!(
                "classes {:?}, expected {POSTURE_CLASSES:?}",
                file.classes
            ));
        }
        if file.weights.len() != POSTURE_CLASSES.len() || file.bias.len() != POSTURE_CLASSES.len() {
            return fail(format!(
                "{} weight rows and {} biases, expected {}",
                file.weights.len(),
                file.bias.len(),
                POSTURE_CLASSES.len()
            ));
        }
        if let Some(row) = file.weights.iter().find(|w| w.len() != embedder.dim) {
            return fail(format!(
                "weight row of length {} (expected {})",
                row.len(),
                embedder.dim
            ));
        }
        if file
            .weights
            .iter()
            .flatten()
            .chain(&file.bias)
            .any(|v| !v.is_finite())
        {
            return fail("non-finite weights".to_owned());
        }
        Ok(Self {
            weights: file.weights,
            bias: file.bias,
            info: PostureHeadInfo {
                version: file.version,
                sha256: sha256.to_ascii_lowercase(),
            },
        })
    }

    pub fn info(&self) -> &PostureHeadInfo {
        &self.info
    }

    /// Softmax probabilities of [`POSTURE_CLASSES`] for one embedding (extra or missing values
    /// count as 0).
    pub fn predict(&self, embedding: &[f32]) -> [f32; 4] {
        let mut z = [0f32; 4];
        for ((zi, w), b) in z.iter_mut().zip(&self.weights).zip(&self.bias) {
            *zi = w.iter().zip(embedding).map(|(w, x)| w * x).sum::<f32>() + b;
        }
        let max = z.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let mut sum = 0.0;
        for zi in &mut z {
            *zi = (*zi - max).exp();
            sum += *zi;
        }
        z.map(|e| e / sum)
    }
}
