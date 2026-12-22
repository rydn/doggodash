//! The tagger interface shared by `YAMNet` and the test fake.

use crate::dsp::Patch;

use super::classes::KindScores;
use super::head::HeadInfo;
use dd_vision::detector::EpActive;

/// Patches per inference call at most (batched across cameras by the caller).
pub const MAX_BATCH: usize = 8;

/// sha256 reported by taggers that have no model file.
pub const NO_MODEL_SHA256: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

/// Why a tagger could not be loaded or could not score a batch.
#[derive(Debug, thiserror::Error)]
pub enum TagError {
    #[error("class map: {0}")]
    ClassMap(String),
    #[error("model: {0}")]
    Model(String),
    #[error("model does not match the YAMNet contract: {0}")]
    Contract(String),
    #[error("bark head: {0}")]
    Head(String),
    #[error("inference: {0}")]
    Infer(String),
}

/// What is loaded, for `Hello.audioModel` and `BarkEnd.tagger`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaggerInfo {
    /// `"yamnet"` or `"tone"`.
    pub name: String,
    /// Lowercase hex sha256 of the model file ([`NO_MODEL_SHA256`] without one).
    pub sha256: String,
    pub head: Option<HeadInfo>,
    /// The execution provider running the model.
    pub ep: EpActive,
    /// Why the configured accelerated provider is not used, when the tagger fell back to the
    /// CPU.
    pub ep_error: Option<String>,
}

/// The tagger's verdict on one patch.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TagOutput {
    pub kinds: KindScores,
    /// The three best `YAMNet` classes `(index, score)`, best first (zeros for the tone fake).
    pub top: [(u16, f32); 3],
    /// The 1024-d `YAMNet` embedding, when the tagger has one.
    pub embedding: Option<Box<[f32]>>,
}

/// Scores patches. One instance is owned by the `dd-audio` thread.
pub trait Tagger: Send {
    fn info(&self) -> &TaggerInfo;

    /// One output per patch, in order. Callers pass at most [`MAX_BATCH`] patches; more are
    /// split internally.
    fn infer(&mut self, patches: &[&Patch]) -> Result<Vec<TagOutput>, TagError>;
}
