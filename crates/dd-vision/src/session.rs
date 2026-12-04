//! The one ort session builder (`PreferCPU` policy, `CoreML` `MLProgram`, model cache).
//!
//! Every ort session in `DoggoDash` is created by [`build_session`] (a unit test checks that no
//! other file of this crate creates one). It always sets `AutoDevicePolicy::PreferCPU`: ort
//! 2.0.0-rc.15 defaults to `MaxEfficiency`, which on macOS silently adds `CoreML` in the
//! `NeuralNetwork` format, and RF-DETR does not compile in that format (memory
//! `vision/ort-auto-device-policy`, `spikes/inference-bench/results.md`). `CoreML` is then
//! registered explicitly, `MLProgram` on all compute units, with `error_on_failure`.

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

/// The process-wide ONNX Runtime environment. ort allows one per process and it must outlive
/// every session, so it is created once here and never dropped.
pub fn environment() -> Result<&'static Environment, LoadError> {
    static ENVIRONMENT: OnceLock<Result<Environment, String>> = OnceLock::new();
    ENVIRONMENT
        .get_or_init(|| {
            ort::init()
                .with_name("dd-vision")
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| LoadError::Environment(e.clone()))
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
/// sessions. With [`Ep::Coreml`] any `CoreML` problem is an error (no silent CPU fallback): the
/// caller decides what to fall back to.
pub fn build_session(model: &Path, ep: &Ep, options: SessionOptions) -> Result<Session, LoadError> {
    if !model.is_file() {
        return Err(LoadError::ModelMissing(model.to_owned()));
    }
    let mut builder = session_builder(options)?;
    let coreml = match ep {
        Ep::Cpu => false,
        Ep::Coreml { cache_dir } => {
            register_coreml(&mut builder, cache_dir.as_deref())?;
            true
        }
    };
    builder.commit_from_file(model).map_err(|e| {
        if coreml {
            LoadError::Coreml(e.to_string())
        } else {
            LoadError::Session(e.to_string())
        }
    })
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
