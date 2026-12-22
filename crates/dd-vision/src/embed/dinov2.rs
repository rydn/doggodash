//! `DINOv2-S` through ort: the final-LayerNorm CLS token of a 224 x 224 crop, L2-normalised.
//!
//! Model contract (`models/MODELS.md`, `tools/export-dinov2`): input `pixel_values` f32
//! `[1, 3, 224, 224]` (RGB, /255, `ImageNet` mean / std, like RF-DETR), output `embedding` f32
//! `[1, 384]`, no L2 norm in the graph. The session comes from [`build_session`] like every other
//! (one ort environment per process).

use std::path::PathBuf;

use ort::session::Session;
use ort::value::TensorRef;

use super::{
    EMBED_DIM, EMBED_INPUT_LEN, EMBED_SIZE, EmbedError, Embedder, EmbedderInfo, PAD_RGB,
    check_input, l2_normalise,
};
use crate::detector::Rgb24Frame;
use crate::preprocess::Preprocessor;
use crate::session::{Ep, LoadError, SessionOptions, build_session, verify_model};

/// The name the embedder reports.
pub const DINOV2_NAME: &str = "dinov2-s";
/// The output the contract requires.
pub const OUTPUT_EMBEDDING: &str = "embedding";

/// Where the model is and how to run it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dinov2Config {
    pub model_path: PathBuf,
    /// Expected lowercase hex sha256 of the model file (checked before anything is built).
    pub sha256: String,
    /// [`Ep::Cpu`] by default. With [`Ep::Coreml`] a failure to build falls back to the CPU
    /// (logged; [`EmbedderInfo::ep`] tells which one runs).
    pub ep: Ep,
    /// One intra-op thread by default: embeddings are rare (a few per second at most) and
    /// should not compete with detection.
    pub session: SessionOptions,
}

impl Dinov2Config {
    pub fn new(model_path: impl Into<PathBuf>, sha256: impl Into<String>) -> Self {
        Self {
            model_path: model_path.into(),
            sha256: sha256.into(),
            ep: Ep::Cpu,
            session: SessionOptions { intra_threads: 1 },
        }
    }
}

/// See the module docs. Owned by one thread.
pub struct Dinov2Embedder {
    session: Session,
    input_name: String,
    pre: Preprocessor,
    info: EmbedderInfo,
}

impl std::fmt::Debug for Dinov2Embedder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Dinov2Embedder")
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
    let side = i64::from(EMBED_SIZE);
    match input.dtype().tensor_shape().map(|s| -> &[i64] { s }) {
        Some([1, 3, h, w]) if *h == side && *w == side => {}
        other => {
            return Err(LoadError::Contract(format!(
                "expected a [1, 3, {side}, {side}] input, got {other:?}"
            )));
        }
    }
    let output = session
        .outputs()
        .iter()
        .find(|o| o.name() == OUTPUT_EMBEDDING)
        .ok_or_else(|| LoadError::Contract(format!("no output named {OUTPUT_EMBEDDING:?}")))?;
    let dim = i64::try_from(EMBED_DIM).unwrap_or(i64::MAX);
    match output.dtype().tensor_shape().map(|s| -> &[i64] { s }) {
        // A dynamic batch (-1) is accepted; the warm-up run checks the real length.
        Some([b, d]) if *d == dim && (*b == 1 || *b < 0) => {}
        other => {
            return Err(LoadError::Contract(format!(
                "expected a [1, {EMBED_DIM}] {OUTPUT_EMBEDDING:?} output, got {other:?}"
            )));
        }
    }
    Ok(input.name().to_owned())
}

impl Dinov2Embedder {
    /// Verifies the model hash, builds the session on `config.ep` (falling back to the CPU, with
    /// the reason in the info, when `CoreML` or CUDA fails to build or to warm up), checks the contract and runs one warm-up crop.
    pub fn load(config: &Dinov2Config) -> Result<Self, LoadError> {
        let sha256 = verify_model(&config.model_path, Some(&config.sha256))?;
        if config.ep == Ep::Cpu {
            return Self::load_on(config, &Ep::Cpu, sha256, None);
        }
        match Self::load_on(config, &config.ep, sha256.clone(), None) {
            Ok(loaded) => Ok(loaded),
            Err(e) => {
                let ep = config.ep.active();
                tracing::warn!(error = %e, ?ep, "DINOv2 accelerated session failed; using the CPU");
                Self::load_on(config, &Ep::Cpu, sha256, Some(e.to_string()))
            }
        }
    }

    /// Builds the session on `ep`, checks the contract and runs one warm-up crop.
    fn load_on(
        config: &Dinov2Config,
        ep: &Ep,
        sha256: String,
        ep_error: Option<String>,
    ) -> Result<Self, LoadError> {
        let session = build_session(&config.model_path, ep, config.session)?;
        let input_name = check_contract(&session)?;
        let mut embedder = Self {
            session,
            input_name,
            pre: Preprocessor::new(EMBED_SIZE, EMBED_SIZE),
            info: EmbedderInfo {
                name: DINOV2_NAME.to_owned(),
                sha256,
                dim: EMBED_DIM,
                ep: ep.active(),
                ep_error,
            },
        };
        let blank = PAD_RGB.repeat(EMBED_INPUT_LEN / 3);
        embedder
            .embed(&blank)
            .map_err(|e| LoadError::Contract(format!("warm-up: {e}")))?;
        Ok(embedder)
    }
}

impl Embedder for Dinov2Embedder {
    fn embed(&mut self, rgb: &[u8]) -> Result<Vec<f32>, EmbedError> {
        check_input(rgb)?;
        let frame = Rgb24Frame::new(EMBED_SIZE, EMBED_SIZE, rgb)
            .map_err(|e| EmbedError::Run(e.to_string()))?;
        let shape = self.pre.shape();
        let input = self
            .pre
            .fill(&frame)
            .map_err(|e| EmbedError::Run(e.to_string()))?;
        let run = |e: ort::Error| EmbedError::Run(e.to_string());
        let tensor = TensorRef::from_array_view((shape, input)).map_err(run)?;
        let outputs = self
            .session
            .run(ort::inputs![self.input_name.as_str() => tensor])
            .map_err(run)?;
        let (_, values) = outputs
            .get(OUTPUT_EMBEDDING)
            .ok_or_else(|| EmbedError::Contract(format!("no output named {OUTPUT_EMBEDDING:?}")))?
            .try_extract_tensor::<f32>()
            .map_err(|e| EmbedError::Contract(e.to_string()))?;
        if values.len() != EMBED_DIM {
            return Err(EmbedError::Contract(format!(
                "{OUTPUT_EMBEDDING} has {} values, expected {EMBED_DIM}",
                values.len()
            )));
        }
        if values.iter().any(|v| !v.is_finite()) {
            return Err(EmbedError::Run("non-finite embedding".to_owned()));
        }
        let mut v = values.to_vec();
        l2_normalise(&mut v);
        Ok(v)
    }

    fn info(&self) -> EmbedderInfo {
        self.info.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_to_one_cpu_thread() {
        let c = Dinov2Config::new("/models/dinov2-s.onnx", "ab");
        assert_eq!(c.ep, Ep::Cpu);
        assert_eq!(c.session.intra_threads, 1);
    }

    #[test]
    fn missing_or_wrong_models_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let missing = Dinov2Config::new(dir.path().join("nope.onnx"), "00");
        assert!(matches!(
            Dinov2Embedder::load(&missing),
            Err(LoadError::ModelMissing(_))
        ));
        let path = dir.path().join("garbage.onnx");
        std::fs::write(&path, b"abc").unwrap();
        // The hash is checked before a session is built.
        assert!(matches!(
            Dinov2Embedder::load(&Dinov2Config::new(&path, "00")),
            Err(LoadError::HashMismatch { .. })
        ));
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(matches!(
            Dinov2Embedder::load(&Dinov2Config::new(&path, abc)),
            Err(LoadError::Session(_))
        ));
    }
}
