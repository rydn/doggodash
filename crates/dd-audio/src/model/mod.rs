//! Model loading, tagging and the bark head.
//!
//! - [`classes`]: the `YAMNet` class map and the dog kinds derived from it (by mid).
//! - [`tagger`]: the [`Tagger`] trait shared by `YAMNet` and the tone fake.
//! - [`yamnet`]: `YAMNet` through ort (CPU, one session).
//! - [`tone`]: [`ToneTagger`], a deterministic test fake that scores a marker frequency.
//! - [`head`]: the optional fine-tuned per-kind logistic head over the `YAMNet` embedding.

pub mod classes;
pub mod head;
pub mod tagger;
pub mod tone;
pub mod yamnet;

pub use classes::{ClassMap, Kind, KindScores, TARGET_MIDS, Target};
pub use head::{EMBEDDING_DIM, Head, HeadConfig, HeadInfo};
pub use tagger::{MAX_BATCH, NO_MODEL_SHA256, TagError, TagOutput, Tagger, TaggerInfo};
pub use tone::ToneTagger;
pub use yamnet::{YamnetConfig, YamnetTagger};
