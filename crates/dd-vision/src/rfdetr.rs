//! RF-DETR detector over an ort session, with CPU-first then `CoreML` or CUDA hot-swap.
//!
//! Start-up: the model hash is checked, a CPU session is built (~0.1 s) and serves frames at
//! once. With `ep: auto | coreml` on macOS a `CoreML` session is compiled on a background thread
//! (20 to 34 s and ~2 GB peak without a cache, see `spikes/inference-bench/results.md`), warmed
//! up with one inference, and swapped in at the next frame boundary; the CPU session is then
//! dropped. Any `CoreML` failure keeps the CPU session and is reported in [`EpStatus`]. If the
//! `CoreML` session later fails to run several frames in a row, a CPU session replaces it.
//!
//! `ep: cuda` (a `cuda` feature build, Linux/NVIDIA) works the same way: the CUDA session is
//! built and warmed up in the background (a second or two), swapped in, and any failure keeps
//! or brings back the CPU session with `EpStatus::cuda` failed and the reason in `error`.

use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

use ort::session::Session;
use ort::value::TensorRef;

use crate::detector::{
    CoremlState, CudaState, DetectError, Detection, Detector, DetectorInfo, EpActive, EpPreference,
    EpStatus, Rgb24Frame,
};
use crate::postprocess::{PostprocessConfig, decode};
use crate::preprocess::Preprocessor;
use crate::session::{
    CudaOptions, Ep, LoadError, SessionOptions, build_session, coreml_cache_dir, coreml_supported,
    cuda_unsupported_reason, prune_coreml_cache, verify_model,
};

/// Output names of the RF-DETR export (`models/MODELS.md`).
pub const OUTPUT_BOXES: &str = "dets";
pub const OUTPUT_LOGITS: &str = "labels";

/// Consecutive `CoreML` or CUDA inference failures after which the detector goes back to CPU.
const ACCEL_MAX_FAILURES: u32 = 3;

/// How to load an RF-DETR model.
#[derive(Debug, Clone, PartialEq)]
pub struct RfDetrConfig {
    pub model_path: PathBuf,
    /// Expected lowercase hex sha256; `None` skips the check (the hash is still computed and
    /// reported).
    pub model_sha256: Option<String>,
    pub ep: EpPreference,
    /// Root of the `CoreML` compiled-model cache (`<data_dir>/analytics/coreml-cache`); the
    /// model's own directory below it comes from [`coreml_cache_dir`]. `None` compiles on every
    /// start.
    pub coreml_cache_root: Option<PathBuf>,
    /// Device and arena cap of the CUDA session (`ep: cuda`).
    pub cuda: CudaOptions,
    pub session: SessionOptions,
    pub postprocess: PostprocessConfig,
}

impl RfDetrConfig {
    /// Defaults: no hash check, `ep: auto`, no `CoreML` cache, 2 intra-op threads, all four
    /// classes.
    pub fn new(model_path: impl Into<PathBuf>) -> Self {
        Self {
            model_path: model_path.into(),
            model_sha256: None,
            ep: EpPreference::Auto,
            coreml_cache_root: None,
            cuda: CudaOptions::default(),
            session: SessionOptions::default(),
            postprocess: PostprocessConfig::default(),
        }
    }
}

/// Input name and size of a loaded model, checked against the RF-DETR contract.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ModelIo {
    input_name: String,
    /// (width, height)
    size: (u32, u32),
}

impl ModelIo {
    fn of(session: &Session) -> Result<Self, LoadError> {
        let input = session
            .inputs()
            .first()
            .ok_or_else(|| LoadError::Contract("the model has no inputs".to_owned()))?;
        let shape = input
            .dtype()
            .tensor_shape()
            .ok_or_else(|| LoadError::Contract("the input is not a tensor".to_owned()))?;
        let size = match shape.as_ref() {
            [1, 3, h, w] if *h > 0 && *w > 0 => (
                u32::try_from(*w).map_err(|e| LoadError::Contract(e.to_string()))?,
                u32::try_from(*h).map_err(|e| LoadError::Contract(e.to_string()))?,
            ),
            other => {
                return Err(LoadError::Contract(format!(
                    "expected a static [1, 3, H, W] input, got {other:?}"
                )));
            }
        };
        for name in [OUTPUT_BOXES, OUTPUT_LOGITS] {
            if !session.outputs().iter().any(|o| o.name() == name) {
                return Err(LoadError::Contract(format!("no output named {name:?}")));
            }
        }
        Ok(Self {
            input_name: input.name().to_owned(),
            size,
        })
    }

    fn shape(&self) -> [usize; 4] {
        [1, 3, self.size.1 as usize, self.size.0 as usize]
    }
}

/// An accelerated session ready to swap in, or why there is none.
type AccelOutcome = Result<(Session, Duration), String>;

/// The accelerated provider a background build is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Accel {
    Coreml,
    Cuda,
}

impl Accel {
    const fn name(self) -> &'static str {
        match self {
            Self::Coreml => "CoreML",
            Self::Cuda => "CUDA",
        }
    }
}

/// RF-DETR through ort. Owned by one thread; see the module docs for the EP life cycle.
pub struct RfDetr {
    session: Session,
    io: ModelIo,
    pre: Preprocessor,
    post: PostprocessConfig,
    model_path: PathBuf,
    options: SessionOptions,
    name: String,
    sha256: String,
    ep: EpStatus,
    pending: Option<(Accel, Receiver<AccelOutcome>)>,
    /// The EP status changed (swap, failed build, CPU fall-back) and `poll_ep` has not reported
    /// it yet. `detect()` applies swaps itself, so this latches them for the pipeline.
    ep_dirty: bool,
    accel_failures: u32,
}

impl RfDetr {
    /// Verifies the model, builds the CPU session and, when asked for and available, starts the
    /// `CoreML` build in the background.
    pub fn load(config: &RfDetrConfig) -> Result<Self, LoadError> {
        let sha256 = verify_model(&config.model_path, config.model_sha256.as_deref())?;
        let session = build_session(&config.model_path, &Ep::Cpu, config.session)?;
        let io = ModelIo::of(&session)?;
        let name = config
            .model_path
            .file_stem()
            .map_or_else(|| "model".to_owned(), |s| s.to_string_lossy().into_owned());
        let mut detector = Self {
            pre: Preprocessor::new(io.size.0, io.size.1),
            session,
            io,
            post: config.postprocess.clone(),
            model_path: config.model_path.clone(),
            options: config.session,
            name,
            sha256,
            ep: EpStatus::cpu_only(),
            pending: None,
            ep_dirty: false,
            accel_failures: 0,
        };
        match (config.ep, coreml_supported()) {
            (EpPreference::Cpu, _) | (EpPreference::Auto, false) => {}
            (EpPreference::Coreml, false) => {
                detector.ep.coreml = CoremlState::Failed;
                detector.ep.error = Some("CoreML is only available on macOS".to_owned());
            }
            (EpPreference::Auto | EpPreference::Coreml, true) => {
                let cache_dir = config.coreml_cache_root.as_deref().map(|root| {
                    let dir = coreml_cache_dir(root, &detector.sha256);
                    prune_coreml_cache(root, &dir);
                    dir
                });
                detector.start_accel(Accel::Coreml, Ep::Coreml { cache_dir });
            }
            (EpPreference::Cuda, _) => match cuda_unsupported_reason() {
                Some(reason) => {
                    tracing::error!(model = %detector.name, reason, "ep: cuda, but staying on CPU");
                    detector.ep.cuda = CudaState::Failed;
                    detector.ep.error = Some(reason.to_owned());
                }
                None => detector.start_accel(Accel::Cuda, Ep::Cuda(config.cuda)),
            },
        }
        Ok(detector)
    }

    fn set_state(&mut self, accel: Accel, building: bool) {
        match (accel, building) {
            (Accel::Coreml, true) => self.ep.coreml = CoremlState::Compiling,
            (Accel::Coreml, false) => self.ep.coreml = CoremlState::Failed,
            (Accel::Cuda, true) => self.ep.cuda = CudaState::Building,
            (Accel::Cuda, false) => self.ep.cuda = CudaState::Failed,
        }
    }

    fn start_accel(&mut self, accel: Accel, ep: Ep) {
        let (tx, rx) = mpsc::channel();
        let model = self.model_path.clone();
        let options = self.options;
        let io = self.io.clone();
        let post = self.post.clone();
        let thread_name = match accel {
            Accel::Coreml => "dd-vision-coreml",
            Accel::Cuda => "dd-vision-cuda",
        };
        let spawned = std::thread::Builder::new()
            .name(thread_name.to_owned())
            .spawn(move || {
                let started = Instant::now();
                let outcome = match ep {
                    Ep::Coreml { cache_dir } => {
                        build_coreml(&model, cache_dir, options, &io, &post)
                    }
                    other => build_and_warm_up(&model, &other, options, &io, &post),
                }
                .map(|session| (session, started.elapsed()));
                // The detector may be gone (daemon shutting down); nothing to do then.
                let _ = tx.send(outcome);
            });
        match spawned {
            Ok(_) => {
                tracing::info!(model = %self.name, ep = accel.name(), "building the accelerated session in the background");
                self.set_state(accel, true);
                self.pending = Some((accel, rx));
            }
            Err(e) => {
                self.set_state(accel, false);
                self.ep.error = Some(format!(
                    "cannot start the {} build thread: {e}",
                    accel.name()
                ));
            }
        }
    }

    /// Swaps in the `CoreML` or CUDA session if it finished building. Returns true when the EP
    /// status changed (ready or failed).
    pub fn poll_swap(&mut self) -> bool {
        let Some((accel, rx)) = &self.pending else {
            return false;
        };
        let accel = *accel;
        match rx.try_recv() {
            Ok(outcome) => {
                self.apply(accel, outcome);
                true
            }
            Err(TryRecvError::Empty) => false,
            Err(TryRecvError::Disconnected) => {
                self.apply(
                    accel,
                    Err(format!(
                        "the {} build thread ended without a result",
                        accel.name()
                    )),
                );
                true
            }
        }
    }

    /// Blocks until the `CoreML` or CUDA build finishes (or `timeout`) and applies the result.
    /// Returns true when an accelerated EP is active afterwards. For tests and start-up timing;
    /// the daemon relies on [`Self::poll_swap`] at frame boundaries.
    pub fn wait_for_accel(&mut self, timeout: Duration) -> bool {
        if let Some((accel, rx)) = &self.pending {
            let accel = *accel;
            match rx.recv_timeout(timeout) {
                Ok(outcome) => self.apply(accel, outcome),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.apply(
                        accel,
                        Err(format!(
                            "the {} build thread ended without a result",
                            accel.name()
                        )),
                    );
                }
            }
        }
        self.ep.active.is_accelerated()
    }

    /// [`Self::wait_for_accel`], true only when `CoreML` is active afterwards.
    pub fn wait_for_coreml(&mut self, timeout: Duration) -> bool {
        self.wait_for_accel(timeout) && self.ep.active == EpActive::Coreml
    }

    fn apply(&mut self, accel: Accel, outcome: AccelOutcome) {
        self.pending = None;
        self.ep_dirty = true;
        match outcome {
            Ok((session, took)) => {
                // Replacing the CPU session drops it (~250 MB).
                self.session = session;
                self.accel_failures = 0;
                let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
                self.ep.error = None;
                match accel {
                    Accel::Coreml => {
                        self.ep.active = EpActive::Coreml;
                        self.ep.coreml = CoremlState::Ready;
                        self.ep.coreml_start_ms = Some(ms);
                    }
                    Accel::Cuda => {
                        self.ep.active = EpActive::Cuda;
                        self.ep.cuda = CudaState::Ready;
                        self.ep.cuda_start_ms = Some(ms);
                    }
                }
                tracing::info!(model = %self.name, ep = accel.name(), start_ms = ms, "switched to the accelerated session");
            }
            Err(error) => {
                tracing::warn!(model = %self.name, ep = accel.name(), %error, "accelerated session unavailable; staying on CPU");
                self.set_state(accel, false);
                self.ep.error = Some(error);
            }
        }
    }

    /// After repeated `CoreML` or CUDA run failures: back to a fresh CPU session.
    fn fall_back_to_cpu(&mut self, error: &DetectError) {
        let accel = if self.ep.active == EpActive::Cuda {
            Accel::Cuda
        } else {
            Accel::Coreml
        };
        match build_session(&self.model_path, &Ep::Cpu, self.options) {
            Ok(session) => {
                tracing::warn!(model = %self.name, ep = accel.name(), %error, "accelerated inference keeps failing; back on CPU");
                self.session = session;
                self.ep_dirty = true;
                self.ep.active = EpActive::Cpu;
                self.set_state(accel, false);
                self.ep.error = Some(format!("{} inference failed: {error}", accel.name()));
                self.accel_failures = 0;
            }
            Err(e) => {
                tracing::error!(model = %self.name, error = %e, "cannot rebuild the CPU session");
            }
        }
    }
}

/// Builds the `CoreML` session and runs one inference on a blank frame, so the first real frame
/// after the swap is not slow and a session that cannot run is never swapped in. A failure with
/// a populated cache (e.g. a compile cut short by a kill) clears the cache and compiles once
/// more from scratch.
fn build_coreml(
    model: &std::path::Path,
    cache_dir: Option<PathBuf>,
    options: SessionOptions,
    io: &ModelIo,
    post: &PostprocessConfig,
) -> Result<Session, String> {
    let cached = cache_dir.as_deref().is_some_and(dir_has_entries);
    let ep = Ep::Coreml {
        cache_dir: cache_dir.clone(),
    };
    match (build_and_warm_up(model, &ep, options, io, post), cache_dir) {
        (Err(error), Some(dir)) if cached => {
            tracing::warn!(
                dir = %dir.display(),
                %error,
                "CoreML failed with a cached model; clearing the cache and compiling again"
            );
            if let Err(e) = std::fs::remove_dir_all(&dir) {
                return Err(format!(
                    "{error}; clearing the CoreML cache {} failed: {e}",
                    dir.display()
                ));
            }
            build_and_warm_up(
                model,
                &Ep::Coreml {
                    cache_dir: Some(dir),
                },
                options,
                io,
                post,
            )
        }
        (outcome, _) => outcome,
    }
}

/// Builds the session on `ep` (`CoreML` or CUDA) and runs one inference on a blank frame.
fn build_and_warm_up(
    model: &std::path::Path,
    ep: &Ep,
    options: SessionOptions,
    io: &ModelIo,
    post: &PostprocessConfig,
) -> Result<Session, String> {
    let started = Instant::now();
    let (name, cache) = match ep {
        Ep::Coreml { cache_dir } => (
            "CoreML",
            if cache_dir.as_deref().is_some_and(dir_has_entries) {
                "hit"
            } else {
                "cold"
            },
        ),
        Ep::Cuda(_) => ("CUDA", "none"),
        Ep::Cpu => ("CPU", "none"),
    };
    let mut session = build_session(model, ep, options).map_err(|e| e.to_string())?;
    let built = started.elapsed();
    let built_io = ModelIo::of(&session).map_err(|e| e.to_string())?;
    if built_io != *io {
        return Err(format!(
            "{name} session input {built_io:?} differs from the CPU session {io:?}"
        ));
    }
    let blank = vec![0f32; io.shape().iter().product()];
    infer(&mut session, io, &blank, post).map_err(|e| format!("{name} warm-up: {e}"))?;
    tracing::info!(
        ep = name,
        session_ms = built.as_millis(),
        warmup_ms = started.elapsed().saturating_sub(built).as_millis(),
        cache,
        "accelerated session built"
    );
    Ok(session)
}

/// Whether a directory exists and is not empty (a `CoreML` cache that was written before).
fn dir_has_entries(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_some())
}

/// One inference on preprocessed input.
fn infer(
    session: &mut Session,
    io: &ModelIo,
    input: &[f32],
    post: &PostprocessConfig,
) -> Result<Vec<Detection>, DetectError> {
    let failed = |e: ort::Error| DetectError::Inference(e.to_string());
    let tensor = TensorRef::from_array_view((io.shape(), input)).map_err(failed)?;
    let outputs = session
        .run(ort::inputs![io.input_name.as_str() => tensor])
        .map_err(failed)?;
    let extract = |name: &str| {
        outputs
            .get(name)
            .ok_or_else(|| DetectError::Output(format!("no output named {name:?}")))?
            .try_extract_tensor::<f32>()
            .map_err(|e| DetectError::Output(format!("{name}: {e}")))
    };
    let (_, boxes) = extract(OUTPUT_BOXES)?;
    let (shape, logits) = extract(OUTPUT_LOGITS)?;
    let classes = shape
        .last()
        .and_then(|&n| usize::try_from(n).ok())
        .ok_or_else(|| DetectError::Output(format!("labels has shape {shape:?}")))?;
    decode(boxes, logits, classes, post)
}

impl Detector for RfDetr {
    fn input_size(&self) -> (u32, u32) {
        self.io.size
    }

    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError> {
        self.poll_swap();
        let input = self.pre.fill(frame)?;
        let result = infer(&mut self.session, &self.io, input, &self.post);
        if self.ep.active.is_accelerated() {
            match &result {
                Ok(_) => self.accel_failures = 0,
                Err(e) => {
                    self.accel_failures += 1;
                    if self.accel_failures >= ACCEL_MAX_FAILURES {
                        self.fall_back_to_cpu(e);
                    }
                }
            }
        }
        result
    }

    fn info(&self) -> DetectorInfo {
        DetectorInfo {
            name: self.name.clone(),
            sha256: Some(self.sha256.clone()),
            input: self.io.size,
            ep: self.ep.clone(),
        }
    }

    fn poll_ep(&mut self) -> bool {
        self.poll_swap();
        std::mem::take(&mut self.ep_dirty)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults() {
        let c = RfDetrConfig::new("models/rfdetr-n.onnx");
        assert_eq!(c.ep, EpPreference::Auto);
        assert_eq!(c.session.intra_threads, 2);
        assert!(c.model_sha256.is_none() && c.coreml_cache_root.is_none());
        assert_eq!(c.cuda, CudaOptions::default());
        assert_eq!(c.postprocess, PostprocessConfig::default());
    }

    #[test]
    fn missing_model_is_a_load_error() {
        let dir = tempfile::tempdir().unwrap();
        let err = RfDetr::load(&RfDetrConfig::new(dir.path().join("rfdetr-n.onnx")))
            .err()
            .unwrap();
        assert!(matches!(err, LoadError::ModelMissing(_)), "{err}");
    }

    #[test]
    fn hash_mismatch_is_checked_before_building_a_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rfdetr-n.onnx");
        std::fs::write(&path, b"not a model").unwrap();
        let mut config = RfDetrConfig::new(&path);
        config.model_sha256 = Some("0".repeat(64));
        let err = RfDetr::load(&config).err().unwrap();
        assert!(matches!(err, LoadError::HashMismatch { .. }), "{err}");
    }

    #[test]
    fn rfdetr_is_a_send_detector() {
        fn assert_send<T: Send>() {}
        assert_send::<RfDetr>();
        let _: Option<Box<dyn Detector>> = None::<Box<RfDetr>>.map(|d| d as Box<dyn Detector>);
    }
}
