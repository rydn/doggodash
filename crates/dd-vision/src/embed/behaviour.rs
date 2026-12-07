//! The behaviour head: a 1-layer GRU over a short window of one dog track's behaviour samples,
//! scoring classes such as eating, digging and toileting. Trained offline by
//! `tools/behaviour-head` and stored as JSON (sha256 checked); `tools/behaviour-head/head.py` is
//! the specification this file implements, and `tests/fixtures/behaviour_reference.json` its
//! parity fixture:
//! ```text
//! {"version":1,"embedding":"dinov2-s","embeddingSha256":"…","pose":"rtmpose-m-ap10k"|null,"poseSha256":"…"|null,
//!  "classes":["eating","digging","toileting","other"],"windowSteps":6,"stepHz":2,"featureDim":443,"hiddenSize":64,
//!  "gru":{"wIh":[3H][D],"wHh":[3H][H],"bIh":[3H],"bHh":[3H]},"out":{"w":[C][2H],"b":[C]},
//!  "norm":{"mean":[D],"std":[D]},"trainedOn":{…}}
//! ```
//! Step features (`D` = 443): the L2-renormalised embedding (zero stays zero), the 17 box-normalised
//! keypoints flattened `x0, y0, s0, …` (51 zeros without a pose, or when the head was trained
//! without poses), then the 8 kinematics values; standardised with `norm`. The GRU (`PyTorch` gate
//! order r, z, n; `h0 = 0`) runs over the present steps only, and `[mean_t h_t, h_last]` goes
//! through the linear output layer and a softmax. Evaluated in f64, like the reference.
//!
//! A head trained on another embedder's (or pose model's) outputs is refused: it would be
//! meaningless.

use std::path::PathBuf;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::EMBED_DIM;

/// The only head file version this build reads.
pub const BEHAVIOUR_VERSION: u32 = 1;
/// Keypoints of one pose (AP-10K).
pub const BEHAVIOUR_KEYPOINTS: usize = 17;
/// Kinematic and geometry values of one step.
pub const BEHAVIOUR_KINEMATICS: usize = 8;
/// Features of one step: embedding, flattened keypoints, kinematics.
pub const BEHAVIOUR_FEATURE_DIM: usize = EMBED_DIM + BEHAVIOUR_KEYPOINTS * 3 + BEHAVIOUR_KINEMATICS;
/// Most steps a head's window may have.
pub const MAX_WINDOW_STEPS: u32 = 16;
/// Largest GRU hidden size accepted (the trainer uses 64).
pub const MAX_HIDDEN: usize = 1024;
/// Most output classes accepted.
pub const MAX_CLASSES: usize = 16;

/// Why a behaviour head was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("behaviour head: {0}")]
pub struct BehaviourError(pub String);

/// Why one window could not be scored.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("behaviour window: {0}")]
pub struct WindowError(pub String);

/// Where the head is and what its sha256 must be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BehaviourConfig {
    pub path: PathBuf,
    pub sha256: String,
}

/// The models whose outputs the head is fed (`name`, `sha256`); a head trained on others is
/// refused.
#[derive(Debug, Clone, Copy)]
pub struct BehaviourInputs<'a> {
    pub embedding: (&'a str, &'a str),
    /// The loaded pose model, `None` when there is none.
    pub pose: Option<(&'a str, &'a str)>,
}

/// What is loaded, for `hello.behaviourHead`.
#[derive(Debug, Clone, PartialEq)]
pub struct BehaviourInfo {
    pub version: u32,
    /// Lowercase hex sha256 of the head file.
    pub sha256: String,
    /// Output classes, in score order.
    pub classes: Vec<String>,
    pub window_steps: u32,
    pub step_hz: f32,
    /// Whether the head was trained with poses (without, keypoints are ignored).
    pub uses_pose: bool,
}

/// One present step of a window.
#[derive(Debug, Clone, Copy)]
pub struct WindowStep<'a> {
    /// The [`EMBED_DIM`] embedding (renormalised here).
    pub vector: &'a [f32],
    /// [`BEHAVIOUR_KEYPOINTS`] box-normalised `[x, y, score]`, `None` without a pose.
    pub keypoints: Option<&'a [[f32; 3]]>,
    /// [`BEHAVIOUR_KINEMATICS`] values.
    pub kinematics: &'a [f32],
}

/// The output of one window.
#[derive(Debug, Clone, PartialEq)]
pub struct WindowScore {
    pub logits: Vec<f64>,
    /// Softmax of the logits, in [`BehaviourInfo::classes`] order.
    pub probs: Vec<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadFile {
    version: u32,
    embedding: String,
    embedding_sha256: String,
    #[serde(default)]
    pose: Option<String>,
    #[serde(default)]
    pose_sha256: Option<String>,
    classes: Vec<String>,
    window_steps: u32,
    step_hz: f32,
    feature_dim: usize,
    hidden_size: usize,
    gru: GruFile,
    out: OutFile,
    norm: NormFile,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GruFile {
    w_ih: Vec<Vec<f64>>,
    w_hh: Vec<Vec<f64>>,
    b_ih: Vec<f64>,
    b_hh: Vec<f64>,
}

#[derive(Debug, Deserialize)]
struct OutFile {
    w: Vec<Vec<f64>>,
    b: Vec<f64>,
}

#[derive(Debug, Deserialize)]
struct NormFile {
    mean: Vec<f64>,
    std: Vec<f64>,
}

/// A row-major matrix.
#[derive(Debug, Clone)]
struct Matrix {
    cols: usize,
    data: Vec<f64>,
}

impl Matrix {
    fn from_rows(
        name: &str,
        rows: Vec<Vec<f64>>,
        want_rows: usize,
        want_cols: usize,
    ) -> Result<Self, BehaviourError> {
        if rows.len() != want_rows || rows.iter().any(|r| r.len() != want_cols) {
            return Err(BehaviourError(format!(
                "{name} is not [{want_rows}][{want_cols}]"
            )));
        }
        Ok(Self {
            cols: want_cols,
            data: rows.into_iter().flatten().collect(),
        })
    }

    /// `out = self · x + bias`.
    fn affine(&self, x: &[f64], bias: &[f64], out: &mut [f64]) {
        for ((o, row), b) in out
            .iter_mut()
            .zip(self.data.chunks_exact(self.cols))
            .zip(bias)
        {
            *o = row.iter().zip(x).map(|(w, x)| w * x).sum::<f64>() + b;
        }
    }
}

fn vector(name: &str, v: Vec<f64>, len: usize) -> Result<Vec<f64>, BehaviourError> {
    if v.len() == len {
        Ok(v)
    } else {
        Err(BehaviourError(format!(
            "{name} has {} values, expected {len}",
            v.len()
        )))
    }
}

/// A loaded behaviour head.
#[derive(Debug, Clone)]
pub struct BehaviourHead {
    hidden: usize,
    w_ih: Matrix,
    w_hh: Matrix,
    b_ih: Vec<f64>,
    b_hh: Vec<f64>,
    out_w: Matrix,
    out_b: Vec<f64>,
    mean: Vec<f64>,
    std: Vec<f64>,
    info: BehaviourInfo,
}

impl BehaviourHead {
    /// Reads, hash-checks and validates the head against the loaded models.
    pub fn load(
        config: &BehaviourConfig,
        inputs: BehaviourInputs<'_>,
    ) -> Result<Self, BehaviourError> {
        let bytes = std::fs::read(&config.path)
            .map_err(|e| BehaviourError(format!("reading {}: {e}", config.path.display())))?;
        let actual = format!("{:x}", Sha256::digest(&bytes));
        if !config.sha256.trim().eq_ignore_ascii_case(&actual) {
            return Err(BehaviourError(format!(
                "hash mismatch: expected {}, got {actual}",
                config.sha256.trim().to_ascii_lowercase()
            )));
        }
        Self::from_json(&bytes, &actual, inputs)
    }

    /// Parses and validates head JSON whose own sha256 is `sha256`.
    pub fn from_json(
        bytes: &[u8],
        sha256: &str,
        inputs: BehaviourInputs<'_>,
    ) -> Result<Self, BehaviourError> {
        let fail = |m: String| Err(BehaviourError(m));
        let file: HeadFile =
            serde_json::from_slice(bytes).map_err(|e| BehaviourError(format!("parsing: {e}")))?;
        if file.version != BEHAVIOUR_VERSION {
            return fail(format!(
                "version {} is not supported (expected {BEHAVIOUR_VERSION})",
                file.version
            ));
        }
        let (emb_name, emb_sha) = inputs.embedding;
        if file.embedding != emb_name || !file.embedding_sha256.eq_ignore_ascii_case(emb_sha) {
            return fail(format!(
                "trained on {} embeddings of model {}, but the embedder is {emb_name} {emb_sha}",
                file.embedding, file.embedding_sha256
            ));
        }
        match (&file.pose, &file.pose_sha256, inputs.pose) {
            (None, _, _) => {}
            (Some(_), None, _) => return fail("pose without poseSha256".to_owned()),
            (Some(p), Some(_), None) => {
                return fail(format!("trained on {p} poses, but no pose model is loaded"));
            }
            (Some(p), Some(s), Some((name, sha))) => {
                if p != name || !s.eq_ignore_ascii_case(sha) {
                    return fail(format!(
                        "trained on {p} poses of model {s}, but the pose model is {name} {sha}"
                    ));
                }
            }
        }
        if file.classes.is_empty() || file.classes.len() > MAX_CLASSES {
            return fail(format!(
                "{} classes, expected 1..={MAX_CLASSES}",
                file.classes.len()
            ));
        }
        if file.window_steps == 0 || file.window_steps > MAX_WINDOW_STEPS {
            return fail(format!(
                "windowSteps {} is not 1..={MAX_WINDOW_STEPS}",
                file.window_steps
            ));
        }
        if !(file.step_hz.is_finite() && file.step_hz > 0.0) {
            return fail(format!("stepHz {} is not positive", file.step_hz));
        }
        if file.feature_dim != BEHAVIOUR_FEATURE_DIM {
            return fail(format!(
                "featureDim {}, expected {BEHAVIOUR_FEATURE_DIM}",
                file.feature_dim
            ));
        }
        let (d, h, c) = (file.feature_dim, file.hidden_size, file.classes.len());
        if h == 0 || h > MAX_HIDDEN {
            return fail(format!("hiddenSize {h} is not 1..={MAX_HIDDEN}"));
        }
        let head = Self {
            hidden: h,
            w_ih: Matrix::from_rows("gru.wIh", file.gru.w_ih, 3 * h, d)?,
            w_hh: Matrix::from_rows("gru.wHh", file.gru.w_hh, 3 * h, h)?,
            b_ih: vector("gru.bIh", file.gru.b_ih, 3 * h)?,
            b_hh: vector("gru.bHh", file.gru.b_hh, 3 * h)?,
            out_w: Matrix::from_rows("out.w", file.out.w, c, 2 * h)?,
            out_b: vector("out.b", file.out.b, c)?,
            mean: vector("norm.mean", file.norm.mean, d)?,
            std: vector("norm.std", file.norm.std, d)?,
            info: BehaviourInfo {
                version: file.version,
                sha256: sha256.to_ascii_lowercase(),
                classes: file.classes,
                window_steps: file.window_steps,
                step_hz: file.step_hz,
                uses_pose: file.pose.is_some(),
            },
        };
        let all = [
            &head.w_ih.data,
            &head.w_hh.data,
            &head.b_ih,
            &head.b_hh,
            &head.out_w.data,
            &head.out_b,
            &head.mean,
            &head.std,
        ];
        if all.iter().any(|v| v.iter().any(|x| !x.is_finite())) {
            return fail("non-finite weights".to_owned());
        }
        if head.std.iter().any(|s| *s <= 0.0) {
            return fail("norm.std must be positive".to_owned());
        }
        Ok(head)
    }

    pub fn info(&self) -> &BehaviourInfo {
        &self.info
    }

    /// The standardised features of one step.
    fn features(&self, step: &WindowStep<'_>) -> Result<Vec<f64>, WindowError> {
        if step.vector.len() != EMBED_DIM || step.vector.iter().any(|v| !v.is_finite()) {
            return Err(WindowError(format!(
                "vector has {} values, expected {EMBED_DIM} finite",
                step.vector.len()
            )));
        }
        if step.kinematics.len() != BEHAVIOUR_KINEMATICS
            || step.kinematics.iter().any(|v| !v.is_finite())
        {
            return Err(WindowError(format!(
                "kinematics has {} values, expected {BEHAVIOUR_KINEMATICS} finite",
                step.kinematics.len()
            )));
        }
        let mut f = Vec::with_capacity(BEHAVIOUR_FEATURE_DIM);
        f.extend(step.vector.iter().map(|v| f64::from(*v)));
        let norm = f.iter().map(|v| v * v).sum::<f64>().sqrt();
        if norm > 0.0 {
            for v in &mut f {
                *v /= norm;
            }
        }
        match step.keypoints.filter(|_| self.info.uses_pose) {
            Some(k) => {
                if k.len() != BEHAVIOUR_KEYPOINTS || k.iter().flatten().any(|v| !v.is_finite()) {
                    return Err(WindowError(format!(
                        "pose has {} keypoints, expected {BEHAVIOUR_KEYPOINTS} finite",
                        k.len()
                    )));
                }
                f.extend(k.iter().flatten().map(|v| f64::from(*v)));
            }
            None => f.extend([0.0; BEHAVIOUR_KEYPOINTS * 3]),
        }
        f.extend(step.kinematics.iter().map(|v| f64::from(*v)));
        for ((v, m), s) in f.iter_mut().zip(&self.mean).zip(&self.std) {
            *v = (*v - m) / s;
        }
        Ok(f)
    }

    /// Scores one window from its present steps, oldest first. A window needs
    /// `windowSteps - 1` or `windowSteps` steps (at least 1).
    pub fn score(&self, steps: &[WindowStep<'_>]) -> Result<WindowScore, WindowError> {
        let most = self.info.window_steps as usize;
        let least = most.saturating_sub(1).max(1);
        if steps.len() < least || steps.len() > most {
            return Err(WindowError(format!(
                "{} present steps, expected {least}..={most}",
                steps.len()
            )));
        }
        let hid = self.hidden;
        let mut h = vec![0.0; hid];
        let mut sum = vec![0.0; hid];
        let mut gi = vec![0.0; 3 * hid];
        let mut gh = vec![0.0; 3 * hid];
        for step in steps {
            let x = self.features(step)?;
            self.w_ih.affine(&x, &self.b_ih, &mut gi);
            self.w_hh.affine(&h, &self.b_hh, &mut gh);
            for j in 0..hid {
                let reset = sigmoid(gi[j] + gh[j]);
                let update = sigmoid(gi[hid + j] + gh[hid + j]);
                let cand = (gi[2 * hid + j] + reset * gh[2 * hid + j]).tanh();
                h[j] = (1.0 - update) * cand + update * h[j];
                sum[j] += h[j];
            }
        }
        let count = steps.len() as f64;
        let mut pooled: Vec<f64> = sum.iter().map(|s| s / count).collect();
        pooled.extend_from_slice(&h);
        let mut logits = vec![0.0; self.out_b.len()];
        self.out_w.affine(&pooled, &self.out_b, &mut logits);
        let probs = softmax(&logits);
        Ok(WindowScore { logits, probs })
    }
}

fn sigmoid(x: f64) -> f64 {
    1.0 / (1.0 + (-x).exp())
}

fn softmax(z: &[f64]) -> Vec<f64> {
    let max = z.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let e: Vec<f64> = z.iter().map(|v| (v - max).exp()).collect();
    let sum: f64 = e.iter().sum();
    e.iter().map(|v| v / sum).collect()
}
