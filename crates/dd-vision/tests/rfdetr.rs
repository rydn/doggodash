//! RF-DETR model tests against the real ONNX model.
//!
//! They need `models/rfdetr-n.onnx` (gitignored; export it as `models/MODELS.md` says) or
//! `DD_MODEL_PATH`, and the public-domain dog photo used by `spikes/inference-bench`
//! (`DD_DOG_IMAGE`, `.dev-data/fixtures/dog.jpg` or `spikes/inference-bench/out/dog.jpg`).
//! Without them every test prints why and passes, so CI (no models) stays green.
//!
//! On macOS the `CoreML` test also prints the first and second `CoreML` start time with the
//! model cache. The cache lives under cargo's target tmp dir, so only the very first run on a
//! machine is cold; `DD_COREML_COLD=1` clears it first to measure a cold start again.
//! Run with `cargo test -p dd-vision --test rfdetr -- --nocapture` to see the timings.
//!
//! The CUDA test needs an NVIDIA GPU, a `cuda` feature build and the runtime libraries, so it
//! only runs with `DD_TEST_CUDA=1` (`ORT_DYLIB_PATH` names the CUDA 12 `libonnxruntime.so`,
//! `LD_LIBRARY_PATH` the CUDA and cuDNN libraries; see `deploy/README.md`).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use dd_vision::classes::ObjectClass;
use dd_vision::detector::{
    CoremlState, CudaState, Detection, Detector, EpActive, EpPreference, Rgb24Frame,
};
use dd_vision::rfdetr::{RfDetr, RfDetrConfig};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn existing(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|p| p.is_file())
}

fn model_path() -> Option<PathBuf> {
    match std::env::var_os("DD_MODEL_PATH") {
        Some(p) => existing([PathBuf::from(p)]),
        None => existing([repo_root().join("models/rfdetr-n.onnx")]),
    }
}

fn dog_image() -> Option<PathBuf> {
    match std::env::var_os("DD_DOG_IMAGE") {
        Some(p) => existing([PathBuf::from(p)]),
        None => existing([
            repo_root().join(".dev-data/fixtures/dog.jpg"),
            repo_root().join("spikes/inference-bench/out/dog.jpg"),
        ]),
    }
}

/// The model and the dog photo, or `None` (after saying why) when either is missing.
fn inputs(test: &str) -> Option<(PathBuf, PathBuf)> {
    let Some(model) = model_path() else {
        eprintln!("{test}: skipped, no model (models/rfdetr-n.onnx or DD_MODEL_PATH)");
        return None;
    };
    let Some(image) = dog_image() else {
        eprintln!("{test}: skipped, no dog photo (DD_DOG_IMAGE or .dev-data/fixtures/dog.jpg)");
        return None;
    };
    Some((model, image))
}

/// The photo stretched to the model input with a bilinear filter, as ffmpeg's
/// `scale=W:H:flags=bilinear` does for camera frames.
fn rgb24(image: &Path, (w, h): (u32, u32)) -> Vec<u8> {
    image::open(image)
        .expect("decoding the dog photo")
        .resize_exact(w, h, image::imageops::FilterType::Triangle)
        .to_rgb8()
        .into_raw()
}

fn best_dog(detections: &[Detection]) -> Option<Detection> {
    detections
        .iter()
        .copied()
        .find(|d| d.class == ObjectClass::Dog)
}

fn assert_dog(detections: &[Detection], min_score: f32, ep: &str) {
    let dog = best_dog(detections).unwrap_or_else(|| panic!("{ep}: no dog in {detections:?}"));
    assert!(
        dog.score >= min_score,
        "{ep}: dog score {} < {min_score}",
        dog.score
    );
    // The dog fills most of the photo.
    assert!(
        dog.bbox.area() > 0.2,
        "{ep}: dog box {:?} too small",
        dog.bbox
    );
    println!("{ep}: dog {:.3} at {:?}", dog.score, dog.bbox.to_array());
}

fn percentile_ms(mut samples: Vec<Duration>, percent: usize) -> f64 {
    samples.sort();
    let i = (samples.len() - 1) * percent / 100;
    samples[i].as_secs_f64() * 1000.0
}

fn time_inferences(detector: &mut RfDetr, frame: &Rgb24Frame<'_>, n: usize) -> (f64, f64) {
    let samples: Vec<Duration> = (0..n)
        .map(|_| {
            let t = Instant::now();
            detector.detect(frame).expect("inference");
            t.elapsed()
        })
        .collect();
    (
        percentile_ms(samples.clone(), 50),
        percentile_ms(samples, 95),
    )
}

#[test]
fn cpu_detects_the_dog() {
    let Some((model, image)) = inputs("cpu_detects_the_dog") else {
        return;
    };
    let mut config = RfDetrConfig::new(&model);
    config.ep = EpPreference::Cpu;
    let started = Instant::now();
    let mut detector = RfDetr::load(&config).expect("loading the model on CPU");
    let load_ms = started.elapsed().as_secs_f64() * 1000.0;

    let info = detector.info();
    assert_eq!(info.name, "rfdetr-n");
    assert_eq!(info.input, (384, 384));
    assert_eq!(info.ep.active, EpActive::Cpu);
    assert_eq!(info.ep.coreml, CoremlState::Off);
    let sha = info.sha256.expect("sha256");
    assert!(sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()));

    let data = rgb24(&image, detector.input_size());
    let frame = Rgb24Frame::new(384, 384, &data).unwrap();
    let detections = detector.detect(&frame).expect("inference");
    assert_dog(&detections, 0.9, "cpu");
    assert!(detections.windows(2).all(|w| w[0].score >= w[1].score));

    // A flat grey frame has nothing confident in it.
    let grey = vec![128u8; data.len()];
    let none = detector
        .detect(&Rgb24Frame::new(384, 384, &grey).unwrap())
        .expect("inference");
    assert!(none.iter().all(|d| d.score < 0.5), "grey frame: {none:?}");

    let (p50, p95) = time_inferences(&mut detector, &frame, 20);
    println!(
        "cpu ({} intra threads): load {load_ms:.0} ms (sha256 + session), infer p50 {p50:.1} ms p95 {p95:.1} ms",
        config.session.intra_threads
    );
}

#[test]
fn hash_mismatch_refuses_the_model() {
    let Some(model) = model_path() else {
        eprintln!("hash_mismatch_refuses_the_model: skipped, no model");
        return;
    };
    let mut config = RfDetrConfig::new(&model);
    config.ep = EpPreference::Cpu;
    config.model_sha256 = Some("0".repeat(64));
    let err = RfDetr::load(&config).err().expect("a hash mismatch");
    assert!(err.to_string().starts_with("model hash mismatch"), "{err}");
}

/// CPU first, `CoreML` compiled in the background and swapped in at a frame boundary, then a
/// second start from the model cache. Prints both start times.
#[cfg(target_os = "macos")]
#[test]
fn coreml_hot_swaps_and_starts_from_the_cache() {
    const COMPILE_TIMEOUT: Duration = Duration::from_secs(240);

    let Some((model, image)) = inputs("coreml_hot_swaps_and_starts_from_the_cache") else {
        return;
    };
    let cache_root = Path::new(env!("CARGO_TARGET_TMPDIR")).join("dd-vision-coreml-cache");
    let mut config = RfDetrConfig::new(&model);
    config.ep = EpPreference::Auto;
    config.coreml_cache_root = Some(cache_root.clone());

    let sha = dd_vision::session::sha256_file(&model).expect("hashing the model");
    let cache_dir = dd_vision::session::coreml_cache_dir(&cache_root, &sha);
    if std::env::var_os("DD_COREML_COLD").is_some() {
        let _ = std::fs::remove_dir_all(&cache_dir);
    }
    let first_was_cold = std::fs::read_dir(&cache_dir).map_or(true, |mut d| d.next().is_none());

    // First start: the CPU session serves at once while CoreML compiles.
    let started = Instant::now();
    let mut detector = RfDetr::load(&config).expect("loading the model");
    assert_eq!(detector.info().ep.active, EpActive::Cpu);
    assert_eq!(detector.info().ep.coreml, CoremlState::Compiling);

    let data = rgb24(&image, detector.input_size());
    let frame = Rgb24Frame::new(384, 384, &data).unwrap();
    assert_dog(
        &detector.detect(&frame).expect("cpu inference"),
        0.9,
        "cpu while compiling",
    );

    // The swap happens inside detect() at a frame boundary.
    while detector.info().ep.coreml == CoremlState::Compiling {
        assert!(
            started.elapsed() < COMPILE_TIMEOUT,
            "CoreML did not finish compiling"
        );
        std::thread::sleep(Duration::from_millis(100));
        detector.detect(&frame).expect("inference while compiling");
    }
    let first = detector.info().ep;
    assert_eq!(
        first.active,
        EpActive::Coreml,
        "CoreML failed: {:?}",
        first.error
    );
    assert_eq!(first.coreml, CoremlState::Ready);
    // detect() applied the swap itself; the pipeline's poll must still report it, exactly once.
    assert!(
        detector.poll_ep(),
        "a swap applied inside detect() was lost"
    );
    assert!(!detector.poll_ep(), "the swap was reported twice");
    // CoreML runs in fp16 on the GPU/ANE: 0.969 instead of 0.974 in phase 0.7.
    assert_dog(
        &detector.detect(&frame).expect("coreml inference"),
        0.9,
        "coreml",
    );
    let (p50, p95) = time_inferences(&mut detector, &frame, 20);
    drop(detector);
    assert!(
        cache_dir.is_dir(),
        "no CoreML cache at {}",
        cache_dir.display()
    );

    // Second start: same cache directory.
    let mut second = RfDetr::load(&config).expect("loading the model again");
    assert!(
        second.wait_for_coreml(COMPILE_TIMEOUT),
        "second CoreML start failed: {:?}",
        second.info().ep
    );
    let second_ep = second.info().ep;
    assert_dog(
        &second.detect(&frame).expect("coreml inference"),
        0.9,
        "coreml from cache",
    );

    println!(
        "coreml first start ({}): {} ms; second start (cache): {} ms; burst infer p50 {p50:.1} ms p95 {p95:.1} ms; cache {}",
        if first_was_cold {
            "cold"
        } else {
            "cache already warm"
        },
        first.coreml_start_ms.unwrap_or_default(),
        second_ep.coreml_start_ms.unwrap_or_default(),
        cache_dir.display()
    );
}

/// `ep: cuda` in a build without the `cuda` feature: the CPU serves and the reason is reported
/// (state failed), never a silent CPU run.
#[cfg(not(feature = "cuda"))]
#[test]
fn cuda_without_the_feature_is_reported() {
    let Some(model) = model_path() else {
        eprintln!("cuda_without_the_feature_is_reported: skipped, no model");
        return;
    };
    let mut config = RfDetrConfig::new(&model);
    config.ep = EpPreference::Cuda;
    let mut detector = RfDetr::load(&config).expect("loading the model");
    assert!(!detector.wait_for_accel(Duration::from_millis(10)));
    let ep = detector.info().ep;
    assert_eq!(ep.active, EpActive::Cpu);
    assert_eq!(ep.cuda, CudaState::Failed);
    assert_eq!(ep.coreml, CoremlState::Off);
    assert!(
        ep.error
            .as_deref()
            .is_some_and(|e| e.contains("without CUDA support")),
        "{:?}",
        ep.error
    );
}

/// CPU first, the CUDA session built in the background and swapped in at a frame boundary; the
/// dog is found on both with nearly the same score. Needs `DD_TEST_CUDA=1` and a GPU.
#[cfg(feature = "cuda")]
#[test]
fn cuda_hot_swaps_and_matches_the_cpu() {
    const BUILD_TIMEOUT: Duration = Duration::from_secs(120);

    if std::env::var_os("DD_TEST_CUDA").is_none() {
        eprintln!("cuda_hot_swaps_and_matches_the_cpu: skipped, DD_TEST_CUDA is not set");
        return;
    }
    let Some((model, image)) = inputs("cuda_hot_swaps_and_matches_the_cpu") else {
        return;
    };
    let mut config = RfDetrConfig::new(&model);
    config.ep = EpPreference::Cuda;
    let mut detector = RfDetr::load(&config).expect("loading the model");
    assert_eq!(detector.info().ep.active, EpActive::Cpu);
    assert_eq!(detector.info().ep.cuda, CudaState::Building);
    let data = rgb24(&image, detector.input_size());
    let frame = Rgb24Frame::new(384, 384, &data).unwrap();
    // One CPU frame only: detect() swaps CUDA in by itself as soon as it is built.
    let first = Instant::now();
    let cpu = detector.detect(&frame).expect("cpu inference");
    let cpu_ms = first.elapsed().as_secs_f64() * 1000.0;

    assert!(
        detector.wait_for_accel(BUILD_TIMEOUT),
        "CUDA failed: {:?}",
        detector.info().ep
    );
    let ep = detector.info().ep;
    assert_eq!((ep.active, ep.cuda), (EpActive::Cuda, CudaState::Ready));
    assert!(detector.poll_ep(), "the swap was not reported");
    let cuda = detector.detect(&frame).expect("cuda inference");
    let (a, b) = (best_dog(&cpu).unwrap(), best_dog(&cuda).unwrap());
    assert!((a.score - b.score).abs() < 0.01, "cpu {a:?} cuda {b:?}");
    assert!(a.bbox.iou(&b.bbox) > 0.98, "cpu {a:?} cuda {b:?}");
    let (p50, p95) = time_inferences(&mut detector, &frame, 50);
    println!(
        "cuda start {} ms; first cpu frame {cpu_ms:.1} ms; cuda p50 {p50:.1} ms p95 {p95:.1} ms; dog cpu {:.4} cuda {:.4}",
        ep.cuda_start_ms.unwrap_or_default(),
        a.score,
        b.score
    );
}

/// `ep: cpu` never builds `CoreML`.
#[test]
fn cpu_preference_never_compiles_coreml() {
    let Some(model) = model_path() else {
        eprintln!("cpu_preference_never_compiles_coreml: skipped, no model");
        return;
    };
    let mut config = RfDetrConfig::new(&model);
    config.ep = EpPreference::Cpu;
    config.coreml_cache_root = Some(tempfile::tempdir().unwrap().keep());
    let mut detector = RfDetr::load(&config).expect("loading the model");
    assert!(!detector.wait_for_coreml(Duration::from_millis(10)));
    assert_eq!(detector.info().ep.coreml, CoremlState::Off);
    assert_eq!(detector.info().ep.cuda, CudaState::Off);
    assert!(!detector.poll_ep());
    let root = config.coreml_cache_root.unwrap();
    assert!(
        std::fs::read_dir(&root).unwrap().next().is_none(),
        "cache dir was written"
    );
    let _ = std::fs::remove_dir_all(root);
}

/// A cache broken by a kill mid-compile must not leave the daemon on CPU forever: the build
/// clears the cache and compiles again. Two cold compiles (~1 min, ~2 GB), so run by hand:
/// `cargo test -p dd-vision --test rfdetr -- --ignored --nocapture`.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "two cold CoreML compiles; run by hand"]
fn coreml_recovers_from_a_corrupt_cache() {
    const COMPILE_TIMEOUT: Duration = Duration::from_secs(240);

    fn corrupt(dir: &Path) -> usize {
        let mut corrupted = 0;
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                corrupted += corrupt(&path);
            } else if path.file_name().is_some_and(|n| n == "model.mil") {
                std::fs::write(&path, b"truncated").unwrap();
                corrupted += 1;
            }
        }
        corrupted
    }

    let Some(model) = model_path() else {
        eprintln!("coreml_recovers_from_a_corrupt_cache: skipped, no model");
        return;
    };
    let root = tempfile::tempdir().unwrap();
    let mut config = RfDetrConfig::new(&model);
    config.coreml_cache_root = Some(root.path().to_owned());

    let mut first = RfDetr::load(&config).expect("loading the model");
    assert!(
        first.wait_for_coreml(COMPILE_TIMEOUT),
        "{:?}",
        first.info().ep
    );
    drop(first);
    assert!(
        corrupt(root.path()) > 0,
        "no compiled model.mil in the cache"
    );

    let mut second = RfDetr::load(&config).expect("loading the model again");
    assert!(
        second.wait_for_coreml(COMPILE_TIMEOUT),
        "{:?}",
        second.info().ep
    );
    println!(
        "coreml after a corrupt cache: active, start {} ms",
        second.info().ep.coreml_start_ms.unwrap_or_default()
    );
}
