//! The one ort session builder (`PreferCPU` policy, `CoreML` `MLProgram`, model cache, CUDA).
//!
//! Every ort session in `DoggoDash` is created by [`build_session`] (a unit test checks that no
//! other file of this crate creates one). It always sets `AutoDevicePolicy::PreferCPU`: ort
//! 2.0.0-rc.15 defaults to `MaxEfficiency`, which on macOS silently adds `CoreML` in the
//! `NeuralNetwork` format, and RF-DETR does not compile in that format (memory
//! `vision/ort-auto-device-policy`, `spikes/inference-bench/results.md`). `CoreML` is then
//! registered explicitly, `MLProgram` on all compute units, with `error_on_failure`.
//!
//! CUDA (Linux, NVIDIA): only with the `cuda` cargo feature. That build does not link the
//! ONNX Runtime pyke ships (its Linux GPU build is CUDA 13, which has no Pascal support) but
//! loads a pinned CUDA 12 build at run time (`load-dynamic`, [`set_runtime_library`]); the CUDA
//! and cuDNN libraries it needs are loaded from their directory by [`preload_cuda_libraries`]
//! (`deploy/README.md`, Linux GPU).

use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use ort::environment::Environment;
use ort::session::Session;
use ort::session::builder::{AutoDevicePolicy, GraphOptimizationLevel, SessionBuilder};
use sha2::{Digest, Sha256};

/// Tag of the ort / ONNX Runtime build, part of the `CoreML` cache directory name so a new ort
/// never loads a model compiled by an older one.
pub const ORT_CACHE_TAG: &str = "ort-rc15";

/// Intra-op threads per session unless configured (design: 2, leaving cores for ffmpeg,
/// go2rtc and Node).
pub const DEFAULT_INTRA_THREADS: usize = 2;

/// Why a model or session could not be loaded.
#[derive(Debug, thiserror::Error)]
pub enum LoadError {
    #[error("model file not found: {0}")]
    ModelMissing(PathBuf),
    #[error("reading model {path}: {source}")]
    ModelRead { path: PathBuf, source: io::Error },
    #[error("model hash mismatch: expected {expected}, got {actual}")]
    HashMismatch { expected: String, actual: String },
    #[error("ONNX Runtime environment: {0}")]
    Environment(String),
    #[error("creating the ort session: {0}")]
    Session(String),
    #[error("CoreML: {0}")]
    Coreml(String),
    #[error("CUDA: {0}")]
    Cuda(String),
    #[error("model does not match the RF-DETR contract: {0}")]
    Contract(String),
}

/// Which execution provider a session is built for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ep {
    Cpu,
    /// `CoreML` `MLProgram` on all compute units; `cache_dir` keeps the compiled model between
    /// starts (see [`coreml_cache_dir`]).
    Coreml {
        cache_dir: Option<PathBuf>,
    },
    /// CUDA on an NVIDIA GPU (`cuda` feature builds only, see [`cuda_supported`]).
    Cuda(CudaOptions),
}

impl Ep {
    /// The provider a session built for this EP runs on.
    pub const fn active(&self) -> crate::detector::EpActive {
        use crate::detector::EpActive;
        match self {
            Self::Cpu => EpActive::Cpu,
            Self::Coreml { .. } => EpActive::Coreml,
            Self::Cuda(_) => EpActive::Cuda,
        }
    }
}

/// Default cap of one session's CUDA memory arena, in MiB.
pub const DEFAULT_CUDA_MEM_LIMIT_MB: u32 = 1024;

/// How a CUDA session uses the GPU.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CudaOptions {
    /// CUDA device ordinal (0 for the first GPU).
    pub device_id: u32,
    /// Cap of this session's device memory arena in MiB (ONNX Runtime's `gpu_mem_limit`; every
    /// session has its own arena). cuDNN workspaces and the CUDA context come on top.
    pub mem_limit_mb: u32,
}

impl Default for CudaOptions {
    fn default() -> Self {
        Self {
            device_id: 0,
            mem_limit_mb: DEFAULT_CUDA_MEM_LIMIT_MB,
        }
    }
}

/// Options shared by every session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionOptions {
    /// ONNX Runtime intra-op threads; 0 leaves ONNX Runtime's default (one per performance core).
    pub intra_threads: usize,
}

impl Default for SessionOptions {
    fn default() -> Self {
        Self {
            intra_threads: DEFAULT_INTRA_THREADS,
        }
    }
}

static RUNTIME_LIBRARY: OnceLock<PathBuf> = OnceLock::new();

/// Sets the ONNX Runtime shared library a `cuda` feature build loads (`libonnxruntime.so` of
/// the pinned CUDA 12 build). Must be called before the first session; returns false when the
/// library was already chosen. Builds without the feature link ONNX Runtime and ignore it.
/// Unset, the library comes from `ORT_DYLIB_PATH`, else the loader's search path.
pub fn set_runtime_library(path: PathBuf) -> bool {
    RUNTIME_LIBRARY.set(path).is_ok()
}

/// The ONNX Runtime library a `cuda` feature build loads (see [`set_runtime_library`]).
pub fn runtime_library() -> PathBuf {
    RUNTIME_LIBRARY.get().cloned().unwrap_or_else(|| {
        std::env::var_os("ORT_DYLIB_PATH")
            .map_or_else(|| PathBuf::from("libonnxruntime.so"), PathBuf::from)
    })
}

/// The process-wide ONNX Runtime environment. ort allows one per process and it must outlive
/// every session, so it is created once here and never dropped.
pub fn environment() -> Result<&'static Environment, LoadError> {
    static ENVIRONMENT: OnceLock<Result<Environment, String>> = OnceLock::new();
    ENVIRONMENT
        .get_or_init(|| {
            init_environment()?
                .with_name("dd-vision")
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| LoadError::Environment(e.clone()))
}

#[cfg(not(feature = "cuda"))]
#[allow(clippy::unnecessary_wraps)] // the `cuda` variant can fail
fn init_environment() -> Result<ort::environment::EnvironmentBuilder, String> {
    Ok(ort::init())
}

/// Loads the ONNX Runtime library first, so a missing or wrong library is an error here and
/// not a panic at the first ort call.
#[cfg(feature = "cuda")]
fn init_environment() -> Result<ort::environment::EnvironmentBuilder, String> {
    let library = runtime_library();
    ort::init_from(&library).map_err(|e| {
        format!(
            "loading the ONNX Runtime library {}: {e}",
            library.display()
        )
    })
}

/// The session builder every session starts from: `PreferCPU` (never ort's default
/// `MaxEfficiency`), full graph optimisation, `intra_threads`.
fn session_builder(options: SessionOptions) -> Result<SessionBuilder, LoadError> {
    let fail = |e: ort::Error<SessionBuilder>| LoadError::Session(e.to_string());
    let mut builder = Session::builder(environment()?)
        .map_err(|e| LoadError::Session(e.to_string()))?
        .with_auto_device(AutoDevicePolicy::PreferCPU)
        .map_err(fail)?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(fail)?;
    if options.intra_threads > 0 {
        builder = builder
            .with_intra_threads(options.intra_threads)
            .map_err(fail)?;
    }
    Ok(builder)
}

/// Builds a session for `model` on `ep`. The only function in `DoggoDash` that creates ort
/// sessions. With [`Ep::Coreml`] or [`Ep::Cuda`] any problem of that provider is an error (no
/// silent CPU fallback): the caller decides what to fall back to.
pub fn build_session(model: &Path, ep: &Ep, options: SessionOptions) -> Result<Session, LoadError> {
    if !model.is_file() {
        return Err(LoadError::ModelMissing(model.to_owned()));
    }
    let mut builder = session_builder(options)?;
    let wrap: fn(String) -> LoadError = match ep {
        Ep::Cpu => LoadError::Session,
        Ep::Coreml { cache_dir } => {
            register_coreml(&mut builder, cache_dir.as_deref())?;
            LoadError::Coreml
        }
        Ep::Cuda(cuda) => {
            register_cuda(&mut builder, *cuda)?;
            LoadError::Cuda
        }
    };
    builder
        .commit_from_file(model)
        .map_err(|e| wrap(e.to_string()))
}

/// The CUDA 12 and cuDNN 9 libraries [`preload_cuda_libraries`] loads, in dependency order.
/// cuDNN loads its sub-libraries (`libcudnn_graph.so.9`, ...) from its own directory, cuFFT
/// its JIT linker. Only these need to be found: ONNX Runtime's CUDA provider has no `RUNPATH`.
pub const CUDA_LIBRARIES: &[&str] = &[
    "libcudart.so.12",
    "libcublasLt.so.12",
    "libcublas.so.12",
    "libcurand.so.10",
    "libcufft.so.11",
    "libcudnn.so.9",
];

/// Why [`preload_cuda_libraries`] failed; every later CUDA session reports it.
#[cfg(feature = "cuda")]
static CUDA_PRELOAD_ERROR: OnceLock<String> = OnceLock::new();

/// Loads [`CUDA_LIBRARIES`] from `dir` (`<data_dir>/lib/cuda`), so the CUDA provider finds
/// them without `LD_LIBRARY_PATH` (which would leak into every ffmpeg the daemon starts). Call
/// before the first CUDA session; loading twice is harmless. A failure is remembered: CUDA
/// sessions then fail with it instead of a less clear provider error.
#[cfg(feature = "cuda")]
pub fn preload_cuda_libraries(dir: &Path) -> Result<(), LoadError> {
    for name in CUDA_LIBRARIES {
        let path = dir.join(name);
        if let Err(e) = ort::util::preload_dylib(&path) {
            let error = format!(
                "loading {}: {e} (install the CUDA libraries: deploy/README.md, Linux GPU)",
                path.display()
            );
            let _ = CUDA_PRELOAD_ERROR.set(error.clone());
            return Err(LoadError::Cuda(error));
        }
    }
    Ok(())
}

/// Without the `cuda` feature there is nothing to load CUDA into.
#[cfg(not(feature = "cuda"))]
pub fn preload_cuda_libraries(_dir: &Path) -> Result<(), LoadError> {
    Err(LoadError::Cuda(
        cuda_unsupported_reason().unwrap_or_default().to_owned(),
    ))
}

/// Whether this build can use CUDA at all (the `cuda` cargo feature).
pub const fn cuda_supported() -> bool {
    cfg!(feature = "cuda")
}

/// Why CUDA cannot be used by this build (`None` for a `cuda` feature build).
pub const fn cuda_unsupported_reason() -> Option<&'static str> {
    if cuda_supported() {
        None
    } else {
        Some("this dd-daemon was built without CUDA support (cargo feature `cuda`, Linux only)")
    }
}

/// CUDA with a capped arena that grows only by what is requested, and the heuristic cuDNN
/// convolution search (the default exhaustive one benchmarks every algorithm with large
/// workspaces, too much for a 4 GB card).
#[cfg(feature = "cuda")]
fn register_cuda(builder: &mut SessionBuilder, cuda: CudaOptions) -> Result<(), LoadError> {
    use ort::ep::cuda::ConvAlgorithmSearch;
    use ort::ep::{ArenaExtendStrategy, CUDA, ExecutionProvider};

    let device_id = i32::try_from(cuda.device_id)
        .map_err(|_| LoadError::Cuda(format!("device id {} is too large", cuda.device_id)))?;
    if let Some(error) = CUDA_PRELOAD_ERROR.get() {
        return Err(LoadError::Cuda(error.clone()));
    }
    if !CUDA::is_available().unwrap_or(false) {
        return Err(LoadError::Cuda(format!(
            "the CUDA execution provider is not in the ONNX Runtime library {}",
            runtime_library().display()
        )));
    }
    CUDA::default()
        .with_device_id(device_id)
        .with_memory_limit(cuda.mem_limit_mb as usize * 1024 * 1024)
        .with_arena_extend_strategy(ArenaExtendStrategy::SameAsRequested)
        .with_conv_algorithm_search(ConvAlgorithmSearch::Heuristic)
        .with_conv_max_workspace(false)
        .build()
        .error_on_failure()
        .register(builder)
        .map_err(|e| LoadError::Cuda(e.to_string()))
}

#[cfg(not(feature = "cuda"))]
fn register_cuda(_builder: &mut SessionBuilder, _cuda: CudaOptions) -> Result<(), LoadError> {
    Err(LoadError::Cuda(
        cuda_unsupported_reason().unwrap_or_default().to_owned(),
    ))
}

/// Whether this build can use `CoreML` at all (macOS only).
pub const fn coreml_supported() -> bool {
    cfg!(target_os = "macos")
}

#[cfg(target_os = "macos")]
fn register_coreml(
    builder: &mut SessionBuilder,
    cache_dir: Option<&Path>,
) -> Result<(), LoadError> {
    use ort::ep::coreml::{ComputeUnits, ModelFormat};
    use ort::ep::{CoreML, ExecutionProvider};

    if !CoreML::is_available().unwrap_or(false) {
        return Err(LoadError::Coreml(
            "the CoreML execution provider is not in this ONNX Runtime build".to_owned(),
        ));
    }
    let mut coreml = CoreML::default()
        .with_model_format(ModelFormat::MLProgram)
        .with_compute_units(ComputeUnits::All)
        .with_static_input_shapes(true);
    if let Some(dir) = cache_dir {
        match std::fs::create_dir_all(dir) {
            Ok(()) => coreml = coreml.with_model_cache_dir(dir.display()),
            // Without a cache CoreML still works; it only compiles again on every start.
            Err(e) => tracing::warn!(
                dir = %dir.display(),
                error = %e,
                "cannot create the CoreML model cache directory; compiling without a cache"
            ),
        }
    }
    coreml
        .build()
        .error_on_failure()
        .register(builder)
        .map_err(|e| LoadError::Coreml(e.to_string()))
}

#[cfg(not(target_os = "macos"))]
fn register_coreml(
    _builder: &mut SessionBuilder,
    _cache_dir: Option<&Path>,
) -> Result<(), LoadError> {
    Err(LoadError::Coreml(
        "CoreML is only available on macOS".to_owned(),
    ))
}

/// `<root>/<first 16 hex chars of the model sha256>-<ORT_CACHE_TAG>`: a new model or a new ort
/// gets a new directory instead of a stale compile. `root` is the configured cache root,
/// `<data_dir>/analytics/coreml-cache` by default.
pub fn coreml_cache_dir(root: &Path, model_sha256: &str) -> PathBuf {
    let prefix = model_sha256.get(..16).unwrap_or(model_sha256);
    root.join(format!("{prefix}-{ORT_CACHE_TAG}"))
}

/// Deletes the cache directories of other models or ort versions under `root` (about 0.5 GB
/// each for RF-DETR N), keeping `keep`. Only entries named like [`coreml_cache_dir`] output
/// (`<16 hex>-ort-<tag>`) are touched, so a misconfigured root loses nothing else. Returns how
/// many were removed.
pub fn prune_coreml_cache(root: &Path, keep: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if path == keep || !is_cache_dir_name(name) || !path.is_dir() {
            continue;
        }
        match std::fs::remove_dir_all(&path) {
            Ok(()) => {
                tracing::info!(dir = %path.display(), "removed a stale CoreML model cache");
                removed += 1;
            }
            Err(e) => {
                tracing::warn!(
                    dir = %path.display(),
                    error = %e,
                    "cannot remove a stale CoreML model cache"
                );
            }
        }
    }
    removed
}

fn is_cache_dir_name(name: &str) -> bool {
    let Some((hash, tag)) = name.split_once("-ort-") else {
        return false;
    };
    hash.len() == 16
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && !tag.is_empty()
        && tag
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// Lowercase hex sha256 of a file, streamed.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Checks that the model exists and, when `expected` is given, that its sha256 matches
/// (case-insensitive). Returns the actual sha256.
pub fn verify_model(path: &Path, expected: Option<&str>) -> Result<String, LoadError> {
    if !path.is_file() {
        return Err(LoadError::ModelMissing(path.to_owned()));
    }
    let actual = sha256_file(path).map_err(|source| LoadError::ModelRead {
        path: path.to_owned(),
        source,
    })?;
    match expected {
        Some(want) if !want.trim().eq_ignore_ascii_case(&actual) => Err(LoadError::HashMismatch {
            expected: want.trim().to_ascii_lowercase(),
            actual,
        }),
        _ => Ok(actual),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builder_is_created_with_the_shared_environment() {
        assert!(session_builder(SessionOptions::default()).is_ok());
        assert!(session_builder(SessionOptions { intra_threads: 0 }).is_ok());
        // The environment is created once and reused.
        let a: *const Environment = environment().unwrap();
        let b: *const Environment = environment().unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn missing_or_invalid_models_are_errors_not_panics() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope.onnx");
        assert!(matches!(
            build_session(&missing, &Ep::Cpu, SessionOptions::default()),
            Err(LoadError::ModelMissing(_))
        ));
        let garbage = dir.path().join("garbage.onnx");
        std::fs::write(&garbage, b"not an onnx model").unwrap();
        assert!(matches!(
            build_session(&garbage, &Ep::Cpu, SessionOptions::default()),
            Err(LoadError::Session(_))
        ));
    }

    #[test]
    fn verifies_the_model_hash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.onnx");
        std::fs::write(&path, b"abc").unwrap();
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256_file(&path).unwrap(), abc);
        assert_eq!(verify_model(&path, None).unwrap(), abc);
        assert_eq!(
            verify_model(&path, Some(&abc.to_ascii_uppercase())).unwrap(),
            abc
        );
        let err = verify_model(&path, Some("00")).unwrap_err();
        assert!(matches!(err, LoadError::HashMismatch { .. }));
        assert!(err.to_string().starts_with("model hash mismatch"));
        assert!(matches!(
            verify_model(&dir.path().join("missing.onnx"), None),
            Err(LoadError::ModelMissing(_))
        ));
    }

    #[test]
    fn cache_dir_is_keyed_by_model_hash_and_ort_version() {
        let root = Path::new("/data/analytics/coreml-cache");
        let sha = "9a56ccc483bab0d36a79ba2dce4b447aef9025746ff0e633fb9fc1dd81db1334";
        assert_eq!(
            coreml_cache_dir(root, sha),
            root.join("9a56ccc483bab0d3-ort-rc15")
        );
        assert_eq!(coreml_cache_dir(root, "short"), root.join("short-ort-rc15"));
    }

    #[test]
    fn prunes_only_other_cache_dirs() {
        let root = tempfile::tempdir().unwrap();
        let keep = coreml_cache_dir(root.path(), "9a56ccc483bab0d36a79ba2dce4b447a");
        let stale_model = root.path().join("f6d71e0c3847917f-ort-rc15");
        let stale_ort = root.path().join("9a56ccc483bab0d3-ort-rc14");
        let unrelated = root.path().join("recordings");
        let not_hex = root.path().join("zzzzzzzzzzzzzzzz-ort-rc15");
        for dir in [&keep, &stale_model, &stale_ort, &unrelated, &not_hex] {
            std::fs::create_dir_all(dir.join("sub")).unwrap();
        }
        let file = root.path().join("0123456789abcdef-ort-rc15");
        std::fs::write(&file, b"a file, not a cache").unwrap();

        assert_eq!(prune_coreml_cache(root.path(), &keep), 2);
        assert!(keep.is_dir() && unrelated.is_dir() && not_hex.is_dir() && file.is_file());
        assert!(!stale_model.exists() && !stale_ort.exists());
        assert_eq!(prune_coreml_cache(&root.path().join("missing"), &keep), 0);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn coreml_is_refused_off_macos() {
        assert!(!coreml_supported());
        let mut builder = session_builder(SessionOptions::default()).unwrap();
        assert!(matches!(
            register_coreml(&mut builder, None),
            Err(LoadError::Coreml(_))
        ));
    }

    #[cfg(not(feature = "cuda"))]
    #[test]
    fn cuda_is_refused_without_the_feature() {
        assert!(!cuda_supported());
        assert!(cuda_unsupported_reason().is_some());
        let mut builder = session_builder(SessionOptions::default()).unwrap();
        let err = register_cuda(&mut builder, CudaOptions::default()).unwrap_err();
        assert!(matches!(err, LoadError::Cuda(_)));
        assert!(err.to_string().contains("without CUDA support"), "{err}");
        assert!(matches!(
            preload_cuda_libraries(Path::new("/nonexistent")),
            Err(LoadError::Cuda(_))
        ));
    }

    #[test]
    fn ep_reports_the_provider_it_runs_on() {
        use crate::detector::EpActive;
        assert_eq!(Ep::Cpu.active(), EpActive::Cpu);
        assert_eq!(Ep::Coreml { cache_dir: None }.active(), EpActive::Coreml);
        assert_eq!(Ep::Cuda(CudaOptions::default()).active(), EpActive::Cuda);
    }

    #[test]
    fn cuda_options_default_to_the_first_gpu_and_a_capped_arena() {
        let c = CudaOptions::default();
        assert_eq!(
            (c.device_id, c.mem_limit_mb),
            (0, DEFAULT_CUDA_MEM_LIMIT_MB)
        );
    }

    /// Every ort session must come from `build_session` (`PreferCPU`). Scans this crate's
    /// sources for other session constructors.
    #[test]
    fn build_session_is_the_only_session_constructor() {
        let needles = [
            concat!("Session", "::builder("),
            concat!("SessionBuilder", "::new("),
            concat!(".commit", "_from_"),
            concat!("ort::", "init("),
        ];
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut offenders = Vec::new();
        let mut stack = vec![src.clone()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    let own = path == src.join("session.rs");
                    for needle in needles {
                        let count = text.matches(needle).count();
                        // session.rs has exactly one of each.
                        if count > usize::from(own) {
                            offenders.push(format!("{}: {needle} x{count}", path.display()));
                        }
                    }
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "sessions created outside build_session: {offenders:?}"
        );
    }
}
