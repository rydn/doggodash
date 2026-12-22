//! `YAMNet` through ort: the patch-input core exported by `tools/export-yamnet`.
//!
//! Contract (`models/MODELS.md`): input `patches` f32 `[N, 96, 64]` (log-mel from
//! [`crate::dsp`]), outputs `scores` `[N, 521]` (sigmoid) and `embeddings` `[N, 1024]`.
//! The session comes from `dd_vision::session::build_session` (CPU EP unless `ep` says CUDA,
//! `PreferCPU`, graph optimisation level 3): ort allows one environment per process and
//! `dd-vision` owns it. A CUDA session that fails to build or to run one warm-up batch is
//! replaced by a CPU one, with the reason in [`TaggerInfo::ep_error`].
//! The model sha256 is checked before the session is built.

use std::path::PathBuf;

use dd_vision::detector::EpActive;
use dd_vision::session::{Ep, SessionOptions, build_session, verify_model};
use ort::session::Session;
use ort::value::TensorRef;

use crate::dsp::{MEL_BANDS, PATCH_FRAMES, Patch};

use super::classes::{ClassMap, YAMNET_CLASSES, top3};
use super::head::{EMBEDDING_DIM, Head, HeadConfig};
use super::tagger::{MAX_BATCH, TagError, TagOutput, Tagger, TaggerInfo};

pub const INPUT_PATCHES: &str = "patches";
pub const OUTPUT_SCORES: &str = "scores";
pub const OUTPUT_EMBEDDINGS: &str = "embeddings";

const PATCH_LEN: usize = PATCH_FRAMES * MEL_BANDS;

/// How to load `YAMNet`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YamnetConfig {
    pub path: PathBuf,
    /// Expected lowercase hex sha256 (required: the model is refused without a match).
    pub sha256: String,
    pub head: Option<HeadConfig>,
    /// ONNX Runtime intra-op threads (design: 1).
    pub intra_threads: usize,
    /// [`Ep::Cpu`], or [`Ep::Cuda`] (falls back to the CPU, with the reason reported).
    pub ep: Ep,
}

/// `YAMNet` (and optionally the bark head) over one CPU session.
pub struct YamnetTagger {
    session: Session,
    classes: ClassMap,
    head: Option<Head>,
    info: TaggerInfo,
    input: Vec<f32>,
}

impl YamnetTagger {
    pub fn load(config: &YamnetConfig) -> Result<Self, TagError> {
        let classes = ClassMap::yamnet()?;
        let sha256 = verify_model(&config.path, Some(&config.sha256))
            .map_err(|e| TagError::Model(e.to_string()))?;
        let options = SessionOptions {
            intra_threads: config.intra_threads,
        };
        let (session, ep_error) = match &config.ep {
            Ep::Cpu => (build_session(&config.path, &Ep::Cpu, options), None),
            accel => match build_and_warm_up(&config.path, accel, options) {
                Ok(session) => (Ok(session), None),
                Err(e) => {
                    tracing::warn!(error = %e, "YAMNet accelerated session failed; using the CPU");
                    (build_session(&config.path, &Ep::Cpu, options), Some(e))
                }
            },
        };
        let session = session.map_err(|e| TagError::Model(e.to_string()))?;
        check_contract(&session)?;
        let ep = if ep_error.is_some() {
            EpActive::Cpu
        } else {
            config.ep.active()
        };
        let head = config
            .head
            .as_ref()
            .map(|h| Head::load(h, &sha256))
            .transpose()?;
        let info = TaggerInfo {
            name: "yamnet".to_owned(),
            sha256,
            head: head.as_ref().map(|h| h.info().clone()),
            ep,
            ep_error,
        };
        Ok(Self {
            session,
            classes,
            head,
            info,
            input: Vec::with_capacity(MAX_BATCH * PATCH_LEN),
        })
    }

    pub fn classes(&self) -> &ClassMap {
        &self.classes
    }

    fn run(&mut self, patches: &[&Patch], out: &mut Vec<TagOutput>) -> Result<(), TagError> {
        let n = patches.len();
        self.input.clear();
        for p in patches {
            if p.data.len() != PATCH_LEN {
                return Err(TagError::Infer(format!(
                    "patch has {} values (expected {PATCH_LEN})",
                    p.data.len()
                )));
            }
            self.input.extend_from_slice(&p.data);
        }
        let failed = |e: ort::Error| TagError::Infer(e.to_string());
        let tensor = TensorRef::from_array_view(([n, PATCH_FRAMES, MEL_BANDS], &self.input[..]))
            .map_err(failed)?;
        let outputs = self
            .session
            .run(ort::inputs![INPUT_PATCHES => tensor])
            .map_err(failed)?;
        let extract = |name: &str, width: usize| {
            let (shape, data) = outputs
                .get(name)
                .ok_or_else(|| TagError::Infer(format!("no output named {name:?}")))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TagError::Infer(format!("{name}: {e}")))?;
            if data.len() != n * width {
                return Err(TagError::Infer(format!(
                    "{name} has shape {shape:?} for a batch of {n}"
                )));
            }
            Ok(data)
        };
        let scores = extract(OUTPUT_SCORES, YAMNET_CLASSES)?;
        let embeddings = extract(OUTPUT_EMBEDDINGS, EMBEDDING_DIM)?;
        let rows = scores.as_chunks::<YAMNET_CLASSES>().0;
        let embs = embeddings.as_chunks::<EMBEDDING_DIM>().0;
        for (row, emb) in rows.iter().zip(embs) {
            let mut kinds = self.classes.kinds(row);
            if let Some(head) = &self.head {
                kinds = head.apply(emb, kinds);
            }
            out.push(TagOutput {
                kinds,
                top: top3(row),
                embedding: Some(emb.as_slice().into()),
            });
        }
        Ok(())
    }
}

/// A session on `ep` that passed the contract check and one silent batch.
fn build_and_warm_up(
    path: &std::path::Path,
    ep: &Ep,
    options: SessionOptions,
) -> Result<Session, String> {
    let mut session = build_session(path, ep, options).map_err(|e| e.to_string())?;
    check_contract(&session).map_err(|e| e.to_string())?;
    let silent = vec![0f32; PATCH_LEN];
    let tensor = TensorRef::from_array_view(([1, PATCH_FRAMES, MEL_BANDS], &silent[..]))
        .map_err(|e| e.to_string())?;
    session
        .run(ort::inputs![INPUT_PATCHES => tensor])
        .map_err(|e| format!("warm-up: {e}"))?;
    Ok(session)
}

/// Checks the input `patches [N,96,64]` and the outputs `scores [N,521]` and
/// `embeddings [N,1024]` (a dynamic dimension is -1).
fn check_contract(session: &Session) -> Result<(), TagError> {
    // `None` is the dynamic batch dimension.
    let dims_match = |shape: &[i64], want: &[Option<usize>]| {
        shape.len() == want.len()
            && shape.iter().zip(want).all(|(&got, want)| match want {
                None => true,
                Some(w) => got < 0 || usize::try_from(got).is_ok_and(|g| g == *w),
            })
    };
    let input = session
        .inputs()
        .iter()
        .find(|i| i.name() == INPUT_PATCHES)
        .ok_or_else(|| TagError::Contract(format!("no input named {INPUT_PATCHES:?}")))?;
    let want_in = [None, Some(PATCH_FRAMES), Some(MEL_BANDS)];
    let shape = input
        .dtype()
        .tensor_shape()
        .ok_or_else(|| TagError::Contract("the input is not a tensor".to_owned()))?;
    if !dims_match(shape, &want_in) {
        return Err(TagError::Contract(format!(
            "input {INPUT_PATCHES} has shape {shape:?}, expected [N, 96, 64]"
        )));
    }
    for (name, width) in [
        (OUTPUT_SCORES, YAMNET_CLASSES),
        (OUTPUT_EMBEDDINGS, EMBEDDING_DIM),
    ] {
        let output = session
            .outputs()
            .iter()
            .find(|o| o.name() == name)
            .ok_or_else(|| TagError::Contract(format!("no output named {name:?}")))?;
        let shape = output
            .dtype()
            .tensor_shape()
            .ok_or_else(|| TagError::Contract(format!("output {name} is not a tensor")))?;
        if !dims_match(shape, &[None, Some(width)]) {
            return Err(TagError::Contract(format!(
                "output {name} has shape {shape:?}, expected [N, {width}]"
            )));
        }
    }
    Ok(())
}

impl Tagger for YamnetTagger {
    fn info(&self) -> &TaggerInfo {
        &self.info
    }

    fn infer(&mut self, patches: &[&Patch]) -> Result<Vec<TagOutput>, TagError> {
        let mut out = Vec::with_capacity(patches.len());
        for batch in patches.chunks(MAX_BATCH) {
            self.run(batch, &mut out)?;
        }
        Ok(out)
    }
}
