//! Runs ONNX models on the CPU and on another execution provider through [`build_session`] and
//! compares them: session start, inference time and the largest output difference.
//!
//! ```sh
//! # Linux, NVIDIA (see deploy/README.md for the runtime libraries):
//! cargo run --release -p dd-vision --features cuda --example ep-check -- --ep cuda \
//!   --cuda-lib-dir <data_dir>/lib/cuda \
//!   <data_dir>/models/rfdetr-n.onnx <data_dir>/models/dinov2-s.onnx
//! # macOS:
//! cargo run --release -p dd-vision --example ep-check -- --ep coreml models/rfdetr-n.onnx
//! ```
//!
//! Inputs are deterministic pseudo-random f32 in -2..2 (dynamic dimensions become 1); models
//! with non-f32 inputs are skipped. Models are only read.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use dd_vision::session::{
    CudaOptions, Ep, SessionOptions, build_session, preload_cuda_libraries, set_runtime_library,
};
use ort::session::Session;
use ort::value::{Tensor, TensorElementType};

struct Args {
    ep: Ep,
    runs: usize,
    models: Vec<PathBuf>,
}

fn usage() -> ! {
    eprintln!(
        "usage: ep-check [--ep cuda|coreml|cpu] [--device N] [--mem-limit-mb N] [--runs N] \
         [--cuda-lib-dir DIR] [--ort-library PATH] MODEL.onnx...\n\
         --cuda-lib-dir loads the CUDA libraries from DIR and, unless --ort-library says\n\
         otherwise, DIR/libonnxruntime.so"
    );
    std::process::exit(2);
}

fn parse_args() -> Args {
    let mut ep_name = "cuda".to_owned();
    let mut cuda = CudaOptions::default();
    let mut runs = 50;
    let mut models = Vec::new();
    let mut lib_dir: Option<PathBuf> = None;
    let mut library: Option<PathBuf> = None;
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().unwrap_or_else(|| usage());
        match arg.as_str() {
            "--ep" => ep_name = value(),
            "--device" => cuda.device_id = value().parse().unwrap_or_else(|_| usage()),
            "--mem-limit-mb" => cuda.mem_limit_mb = value().parse().unwrap_or_else(|_| usage()),
            "--runs" => runs = value().parse().unwrap_or_else(|_| usage()),
            "--ort-library" => library = Some(PathBuf::from(value())),
            "--cuda-lib-dir" => lib_dir = Some(PathBuf::from(value())),
            "-h" | "--help" => usage(),
            other if other.starts_with("--") => usage(),
            other => models.push(PathBuf::from(other)),
        }
    }
    let ep = match ep_name.as_str() {
        "cuda" => Ep::Cuda(cuda),
        "coreml" => Ep::Coreml { cache_dir: None },
        "cpu" => Ep::Cpu,
        _ => usage(),
    };
    if models.is_empty() || runs == 0 {
        usage();
    }
    if let Some(path) = library.or_else(|| lib_dir.as_ref().map(|d| d.join("libonnxruntime.so"))) {
        set_runtime_library(path);
    }
    if let Some(dir) = &lib_dir
        && let Err(e) = preload_cuda_libraries(dir)
    {
        eprintln!("{e}");
        std::process::exit(1);
    }
    Args { ep, runs, models }
}

/// xorshift32 in -2..2, the same sequence for every EP.
fn inputs(session: &Session) -> Result<Vec<(String, Tensor<f32>)>, String> {
    let mut state = 0x9e37_79b9_u32;
    let mut out = Vec::new();
    for input in session.inputs() {
        let dtype = input.dtype();
        if dtype.tensor_type() != Some(TensorElementType::Float32) {
            return Err(format!("input {} is not f32", input.name()));
        }
        let shape: Vec<usize> = dtype
            .tensor_shape()
            .ok_or_else(|| format!("input {} is not a tensor", input.name()))?
            .iter()
            .map(|&d| usize::try_from(d).unwrap_or(1).max(1))
            .collect();
        let len = shape.iter().product();
        let data: Vec<f32> = (0..len)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                #[allow(clippy::cast_precision_loss)]
                let unit = state as f32 / u32::MAX as f32;
                unit.mul_add(4.0, -2.0)
            })
            .collect();
        let tensor = Tensor::from_array((shape, data)).map_err(|e| e.to_string())?;
        out.push((input.name().to_owned(), tensor));
    }
    Ok(out)
}

/// Every f32 output, flattened, by name.
fn run(
    session: &mut Session,
    inputs: &[(String, Tensor<f32>)],
) -> Result<Vec<(String, Vec<f32>)>, String> {
    let feed: Vec<(String, ort::session::SessionInputValue<'_>)> = inputs
        .iter()
        .map(|(name, t)| (name.clone(), t.view().into()))
        .collect();
    let outputs = session.run(feed).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for (name, value) in &outputs {
        if let Ok((_, data)) = value.try_extract_tensor::<f32>() {
            out.push((name.to_owned(), data.to_vec()));
        }
    }
    Ok(out)
}

fn time(session: &mut Session, inputs: &[(String, Tensor<f32>)], runs: usize) -> (f64, f64) {
    let mut samples: Vec<Duration> = (0..runs)
        .map(|_| {
            let t = Instant::now();
            run(session, inputs).expect("inference");
            t.elapsed()
        })
        .collect();
    samples.sort();
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    (
        ms(samples[runs / 2]),
        ms(samples[(runs * 95 / 100).min(runs - 1)]),
    )
}

fn check(model: &Path, ep: &Ep, runs: usize) -> Result<(), String> {
    let options = SessionOptions::default();
    let mut cpu = build_session(model, &Ep::Cpu, options).map_err(|e| e.to_string())?;
    let started = Instant::now();
    let mut other = build_session(model, ep, options).map_err(|e| e.to_string())?;
    let built = started.elapsed();
    let feed = inputs(&cpu)?;
    let first = Instant::now();
    let want = run(&mut cpu, &feed)?;
    let got = run(&mut other, &feed)?;
    let warm = first.elapsed();
    let mut worst = 0f32;
    for ((name, a), (_, b)) in want.iter().zip(&got) {
        let diff = a
            .iter()
            .zip(b)
            .map(|(x, y)| (x - y).abs())
            .fold(0f32, f32::max);
        let scale = a.iter().map(|x| x.abs()).fold(0f32, f32::max);
        println!(
            "  output {name}: {} values, max |diff| {diff:.2e} (max |cpu| {scale:.2e})",
            a.len()
        );
        worst = worst.max(diff);
    }
    let (cpu_p50, cpu_p95) = time(&mut cpu, &feed, runs);
    let (ep_p50, ep_p95) = time(&mut other, &feed, runs);
    println!(
        "  session {:.0} ms, first runs {:.0} ms; cpu p50 {cpu_p50:.1} p95 {cpu_p95:.1} ms; \
         {ep:?} p50 {ep_p50:.1} p95 {ep_p95:.1} ms; max |diff| {worst:.2e}",
        built.as_secs_f64() * 1000.0,
        warm.as_secs_f64() * 1000.0,
    );
    Ok(())
}

fn main() {
    let args = parse_args();
    let mut failed = false;
    for model in &args.models {
        println!("{}", model.display());
        if let Err(e) = check(model, &args.ep, args.runs) {
            println!("  FAILED: {e}");
            failed = true;
        }
    }
    if failed {
        std::process::exit(1);
    }
}
