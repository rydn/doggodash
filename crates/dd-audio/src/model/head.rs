//! The fine-tuned bark head: per-kind logistic regression over the 1024-d `YAMNet` embedding.
//!
//! Trained offline by `tools/bark-head` and stored as JSON (sha256 checked):
//! ```text
//! {"version":1,"embedding":"yamnet","embeddingSha256":"…","kinds":["bark","howl","whine","growl"],
//!  "weights":[[1024 f32] x K],"bias":[K],"suggestedThresholds":{…},"trainedOn":{"clips":N,"date":"…"}}
//! ```
//! When configured, its scores replace the class-derived scores of the kinds it lists; `dog`
//! always stays from `YAMNet`. The settings thresholds always apply: `suggestedThresholds` are
//! only shown in the UI.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::classes::{Kind, KindScores};
use super::tagger::TagError;

/// Length of a `YAMNet` embedding.
pub const EMBEDDING_DIM: usize = 1024;
/// The only head file version this build reads.
pub const HEAD_VERSION: u32 = 1;

/// Where the head is and what its sha256 must be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadConfig {
    pub path: PathBuf,
    pub sha256: String,
}

/// What is loaded, for `Hello.audioModel` and `BarkEnd.headVersion`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadInfo {
    pub version: u32,
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadFile {
    version: u32,
    embedding: String,
    embedding_sha256: String,
    kinds: Vec<Kind>,
    weights: Vec<Vec<f32>>,
    bias: Vec<f32>,
    #[serde(default)]
    suggested_thresholds: BTreeMap<Kind, f32>,
}

/// A loaded head.
#[derive(Debug, Clone)]
pub struct Head {
    kinds: Vec<Kind>,
    weights: Vec<Vec<f32>>,
    bias: Vec<f32>,
    suggested: BTreeMap<Kind, f32>,
    info: HeadInfo,
}

impl Head {
    /// Reads, hash-checks and validates the head. `embedding_sha256` is the sha256 of the
    /// loaded `YAMNet` model: a head trained on another model's embeddings is refused.
    pub fn load(config: &HeadConfig, embedding_sha256: &str) -> Result<Self, TagError> {
        let bytes = std::fs::read(&config.path)
            .map_err(|e| TagError::Head(format!("reading {}: {e}", config.path.display())))?;
        let actual = format!("{:x}", Sha256::digest(&bytes));
        if !config.sha256.trim().eq_ignore_ascii_case(&actual) {
            return Err(TagError::Head(format!(
                "hash mismatch: expected {}, got {actual}",
                config.sha256.trim().to_ascii_lowercase()
            )));
        }
        Self::from_json(&bytes, &actual, embedding_sha256)
    }

    /// Parses and validates head JSON whose own sha256 is `sha256`.
    pub fn from_json(bytes: &[u8], sha256: &str, embedding_sha256: &str) -> Result<Self, TagError> {
        let file: HeadFile =
            serde_json::from_slice(bytes).map_err(|e| TagError::Head(format!("parsing: {e}")))?;
        if file.version != HEAD_VERSION {
            return Err(TagError::Head(format!(
                "version {} is not supported (expected {HEAD_VERSION})",
                file.version
            )));
        }
        if file.embedding != "yamnet" {
            return Err(TagError::Head(format!(
                "embedding {:?} is not yamnet",
                file.embedding
            )));
        }
        if !file.embedding_sha256.eq_ignore_ascii_case(embedding_sha256) {
            return Err(TagError::Head(format!(
                "trained on embeddings of model {}, but the loaded model is {embedding_sha256}",
                file.embedding_sha256
            )));
        }
        if file.kinds.is_empty() {
            return Err(TagError::Head("no kinds".to_owned()));
        }
        for (i, k) in file.kinds.iter().enumerate() {
            if file.kinds[..i].contains(k) {
                return Err(TagError::Head(format!("kind {k} listed twice")));
            }
        }
        if file.weights.len() != file.kinds.len() || file.bias.len() != file.kinds.len() {
            return Err(TagError::Head(format!(
                "{} kinds but {} weight rows and {} biases",
                file.kinds.len(),
                file.weights.len(),
                file.bias.len()
            )));
        }
        if let Some(row) = file.weights.iter().find(|w| w.len() != EMBEDDING_DIM) {
            return Err(TagError::Head(format!(
                "weight row of length {} (expected {EMBEDDING_DIM})",
                row.len()
            )));
        }
        let finite = file.weights.iter().flatten().chain(&file.bias);
        if finite.into_iter().any(|v| !v.is_finite()) {
            return Err(TagError::Head("non-finite weights".to_owned()));
        }
        Ok(Self {
            kinds: file.kinds,
            weights: file.weights,
            bias: file.bias,
            suggested: file.suggested_thresholds,
            info: HeadInfo {
                version: file.version,
                sha256: sha256.to_ascii_lowercase(),
            },
        })
    }

    pub fn info(&self) -> &HeadInfo {
        &self.info
    }

    /// The kinds this head scores.
    pub fn kinds(&self) -> &[Kind] {
        &self.kinds
    }

    /// Thresholds suggested by the trainer (UI only; never applied here).
    pub fn suggested_thresholds(&self) -> &BTreeMap<Kind, f32> {
        &self.suggested
    }

    /// `base` with the head's kinds replaced by `sigmoid(w · embedding + b)`. Kinds the head
    /// does not list, and `dog`, keep their `YAMNet` scores.
    pub fn apply(&self, embedding: &[f32], base: KindScores) -> KindScores {
        let mut out = base;
        for ((kind, w), b) in self.kinds.iter().zip(&self.weights).zip(&self.bias) {
            let z: f32 = w.iter().zip(embedding).map(|(w, x)| w * x).sum::<f32>() + b;
            out.set(*kind, 1.0 / (1.0 + (-z).exp()));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMB_SHA: &str = "9a56ccc483bab0d36a79ba2dce4b447aef9025746ff0e633fb9fc1dd81db1334";

    fn head_json(kinds: &[&str], dim: usize, emb_sha: &str) -> String {
        let rows: Vec<String> = kinds
            .iter()
            .enumerate()
            .map(|(k, _)| {
                let row: Vec<String> = (0..dim)
                    .map(|i| if i == k { "2.0".into() } else { "0.0".into() })
                    .collect();
                format!("[{}]", row.join(","))
            })
            .collect();
        let bias: Vec<&str> = kinds.iter().map(|_| "-1.0").collect();
        let names: Vec<String> = kinds.iter().map(|k| format!("\"{k}\"")).collect();
        format!(
            r#"{{"version":1,"embedding":"yamnet","embeddingSha256":"{emb_sha}","kinds":[{}],"weights":[{}],"bias":[{}],"suggestedThresholds":{{"bark":0.6}},"trainedOn":{{"clips":10,"date":"2026-12-04"}}}}"#,
            names.join(","),
            rows.join(","),
            bias.join(",")
        )
    }

    #[test]
    fn applies_logistic_regression_per_kind() {
        let json = head_json(&["bark", "whine"], EMBEDDING_DIM, EMB_SHA);
        let head = Head::from_json(json.as_bytes(), "AB", EMB_SHA).unwrap();
        assert_eq!(head.info().version, 1);
        assert_eq!(head.info().sha256, "ab");
        assert_eq!(head.kinds(), &[Kind::Bark, Kind::Whine]);
        assert_eq!(head.suggested_thresholds().get(&Kind::Bark), Some(&0.6));
        let mut emb = vec![0.0; EMBEDDING_DIM];
        emb[0] = 1.0; // bark: sigmoid(2 - 1)
        let base = KindScores {
            bark: 0.9,
            howl: 0.4,
            whine: 0.9,
            growl: 0.2,
            dog: 0.7,
        };
        let out = head.apply(&emb, base);
        let s = |z: f32| 1.0 / (1.0 + (-z).exp());
        assert!((out.bark - s(1.0)).abs() < 1e-6);
        assert!((out.whine - s(-1.0)).abs() < 1e-6);
        // Not in the head: unchanged.
        assert!((out.howl - 0.4).abs() < 1e-6 && (out.growl - 0.2).abs() < 1e-6);
        assert!((out.dog - 0.7).abs() < 1e-6);
    }

    #[test]
    fn refuses_mismatched_or_malformed_heads() {
        let other = "0".repeat(64);
        let wrong_model = head_json(&["bark"], EMBEDDING_DIM, &other);
        let err = Head::from_json(wrong_model.as_bytes(), "x", EMB_SHA).unwrap_err();
        assert!(err.to_string().contains("trained on embeddings"), "{err}");
        let short = head_json(&["bark"], 10, EMB_SHA);
        assert!(Head::from_json(short.as_bytes(), "x", EMB_SHA).is_err());
        let twice = head_json(&["bark", "bark"], EMBEDDING_DIM, EMB_SHA);
        assert!(Head::from_json(twice.as_bytes(), "x", EMB_SHA).is_err());
        let v2 =
            head_json(&["bark"], EMBEDDING_DIM, EMB_SHA).replace("\"version\":1", "\"version\":2");
        assert!(Head::from_json(v2.as_bytes(), "x", EMB_SHA).is_err());
        assert!(Head::from_json(b"{}", "x", EMB_SHA).is_err());
    }

    #[test]
    fn load_checks_the_file_hash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bark-head.json");
        let json = head_json(&["bark"], EMBEDDING_DIM, EMB_SHA);
        std::fs::write(&path, &json).unwrap();
        let sha = format!("{:x}", Sha256::digest(json.as_bytes()));
        let ok = Head::load(
            &HeadConfig {
                path: path.clone(),
                sha256: sha.to_ascii_uppercase(),
            },
            EMB_SHA,
        )
        .unwrap();
        assert_eq!(ok.info().sha256, sha);
        let bad = Head::load(
            &HeadConfig {
                path: path.clone(),
                sha256: "0".repeat(64),
            },
            EMB_SHA,
        );
        assert!(bad.unwrap_err().to_string().contains("hash mismatch"));
        let missing = Head::load(
            &HeadConfig {
                path: dir.path().join("nope.json"),
                sha256: sha,
            },
            EMB_SHA,
        );
        assert!(missing.is_err());
    }
}
