//! Phase 0.7 spike: how fast do RF-DETR N and S run through the `ort` crate on this Mac, on the
//! CPU execution provider and on `CoreML`, and can the target load (2 cameras x 5 fps) be sustained?
//!
//! One run = one model on one execution provider: load, warm up, time `--iters` back-to-back
//! inferences, then pace inferences at `--streams x --fps` for `--duration` seconds. Results go to
//! stdout and to `out/<unix-time>-<model>-<variant>.json`. See README.md.

mod stats;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, ValueEnum};
use ort::logging::LogLevel;
use ort::session::Session;
use ort::session::builder::{AutoDevicePolicy, GraphOptimizationLevel, SessionBuilder};
use ort::value::Tensor;
use serde::Serialize;

use crate::stats::{CpuClock, Summary};

/// COCO category id of "dog" in RF-DETR's 91-way label space.
const DOG: usize = 18;
const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const STD: [f32; 3] = [0.229, 0.224, 0.225];

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Ep {
    Cpu,
    Coreml,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Serialize)]
#[serde(rename_all = "kebab-case")]
enum CoremlFormat {
    Mlprogram,
    Neuralnetwork,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Serialize)]
#[serde(rename_all = "kebab-case")]
enum CoremlUnits {
    All,
    CpuGpu,
    CpuAne,
    Cpu,
}

#[derive(Debug, Parser, Serialize)]
#[command(about = "RF-DETR ONNX latency via ort: CPU vs CoreML")]
struct Args {
    /// ONNX model (static [1,3,R,R] input named "input"; outputs "dets" and "labels").
    #[arg(long)]
    model: PathBuf,
    #[arg(long, value_enum, default_value = "cpu")]
    ep: Ep,
    #[arg(long, value_enum, default_value = "mlprogram")]
    coreml_format: CoremlFormat,
    #[arg(long, value_enum, default_value = "all")]
    coreml_units: CoremlUnits,
    /// Intra-op threads for ONNX Runtime (0 = its default, one per performance core).
    #[arg(long, default_value_t = 0)]
    threads: usize,
    #[arg(long, default_value_t = 20)]
    warmup: usize,
    #[arg(long, default_value_t = 300)]
    iters: usize,
    /// Simulated cameras for the sustained-load phase.
    #[arg(long, default_value_t = 2, value_parser = clap::value_parser!(u32).range(1..=1000))]
    streams: u32,
    /// Detection frames per second per camera for the sustained-load phase.
    #[arg(long, default_value_t = 5, value_parser = clap::value_parser!(u32).range(1..=1000))]
    fps: u32,
    /// Sustained-load seconds (0 skips the phase).
    #[arg(long, default_value_t = 60)]
    duration: u64,
    /// Test image (a dog photo enables the detection sanity check). Without it a mid-grey frame
    /// is used and the check is skipped.
    #[arg(long)]
    image: Option<PathBuf>,
    /// Directory for the JSON result.
    #[arg(long, default_value = "spikes/inference-bench/out")]
    out_dir: PathBuf,
    /// Print every ONNX Runtime log line (the `CoreML` partition summary is always captured).
    #[arg(long)]
    verbose_ort: bool,
}

#[derive(Debug, Serialize)]
struct Detection {
    class_id: usize,
    score: f32,
    /// x0, y0, x1, y1 in model-input pixels.
    bbox: [f32; 4],
}

#[derive(Debug, Default, Serialize)]
struct Coverage {
    /// Raw `number of partitions supported by CoreML ...` lines from ORT.
    lines: Vec<String>,
    partitions: Option<u64>,
    graph_nodes: Option<u64>,
    coreml_nodes: Option<u64>,
}

#[derive(Debug, Serialize)]
struct Sustained {
    target_hz: f64,
    duration_s: f64,
    inferences: usize,
    deadline_misses: usize,
    latency: Summary,
    cpu_percent: f64,
}

#[derive(Debug, Serialize)]
struct Report {
    schema_version: u32,
    timestamp: u64,
    git_sha: Option<String>,
    host: Host,
    args: Args,
    variant: String,
    input_size: usize,
    ep_available: bool,
    ep_registered: bool,
    ep_error: Option<String>,
    /// False when the session could not be created (the measurements below are then zero).
    session_created: bool,
    coverage: Coverage,
    session_create_ms: f64,
    first_run_ms: f64,
    latency: Summary,
    throughput_ips: f64,
    burst_cpu_percent: f64,
    sustained: Option<Sustained>,
    peak_rss_mb: f64,
    top_detection: Option<Detection>,
    dog_found: Option<bool>,
}

#[derive(Debug, Serialize)]
struct Host {
    os: String,
    arch: String,
    cpu: Option<String>,
    os_version: Option<String>,
    ort_crate: &'static str,
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();
    let args = Args::parse();
    let report = run(args)?;
    print_report(&report);
    write_report(&report)?;
    if !report.session_created {
        bail!(
            "session creation failed: {}",
            report.ep_error.as_deref().unwrap_or("unknown error")
        );
    }
    if report.dog_found == Some(false) {
        bail!("sanity check failed: no dog detected in the test image");
    }
    Ok(())
}

fn run(args: Args) -> Result<Report> {
    let environment = ort::init().with_name("inference-bench").build()?;
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let sink = Arc::clone(&log);
    let mut builder = session_builder(&environment, &args, sink)?;

    let (variant, ep_available, mut ep_error) = match args.ep {
        Ep::Cpu => ("cpu".to_owned(), true, None),
        Ep::Coreml => register_coreml(&args, &mut builder),
    };
    let ep_registered = ep_error.is_none();

    let created = Instant::now();
    let mut session = match builder.commit_from_file(&args.model) {
        Ok(session) => session,
        Err(e) => {
            // Record the failure in a report instead of discarding it, so it is reproducible.
            ep_error.get_or_insert_with(|| e.to_string());
            let coverage = parse_coverage(&log.lock().map(|l| l.clone()).unwrap_or_default());
            return Ok(report_shell(
                args,
                &variant,
                ep_available,
                ep_error,
                coverage,
                ms(created.elapsed()),
            ));
        }
    };
    let session_create_ms = ms(created.elapsed());
    let coverage = parse_coverage(&log.lock().map(|l| l.clone()).unwrap_or_default());

    let size = input_size(&session)?;
    let input = load_input(args.image.as_deref(), size)?;

    let first = Instant::now();
    let top = infer(&mut session, &input, size)?;
    let first_run_ms = ms(first.elapsed());
    for _ in 0..args.warmup {
        infer(&mut session, &input, size)?;
    }

    let mut latencies = Vec::with_capacity(args.iters);
    let cpu = CpuClock::start();
    let burst = Instant::now();
    for _ in 0..args.iters {
        let t = Instant::now();
        infer(&mut session, &input, size)?;
        latencies.push(ms(t.elapsed()));
    }
    let burst_wall = burst.elapsed();
    let burst_cpu_percent = cpu.percent_since(burst_wall);
    let throughput_ips = args.iters as f64 / burst_wall.as_secs_f64();

    let sustained = if args.duration > 0 {
        Some(sustain(&mut session, &input, size, &args)?)
    } else {
        None
    };

    let dog_found = args
        .image
        .as_ref()
        .map(|_| top.as_ref().is_some_and(|d| d.class_id == DOG));
    let mut report = report_shell(
        args,
        &variant,
        ep_available,
        ep_error,
        coverage,
        session_create_ms,
    );
    report.ep_registered = ep_registered;
    report.session_created = true;
    report.input_size = size;
    report.first_run_ms = first_run_ms;
    report.latency = Summary::of(&latencies);
    report.throughput_ips = throughput_ips;
    report.burst_cpu_percent = burst_cpu_percent;
    report.sustained = sustained;
    report.peak_rss_mb = stats::peak_rss_mb();
    report.top_detection = top;
    report.dog_found = dog_found;
    Ok(report)
}

/// A report with only the identifying fields set; `session_created` is false until a session
/// exists and the measurements are zero.
fn report_shell(
    args: Args,
    variant: &str,
    ep_available: bool,
    ep_error: Option<String>,
    coverage: Coverage,
    session_create_ms: f64,
) -> Report {
    Report {
        schema_version: 1,
        timestamp: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs()),
        git_sha: command_output("git", &["rev-parse", "--short", "HEAD"]),
        host: Host {
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            cpu: command_output("sysctl", &["-n", "machdep.cpu.brand_string"]),
            os_version: command_output("sw_vers", &["-productVersion"]),
            ort_crate: "2.0.0-rc.15",
        },
        variant: format!("{}-{variant}", model_stem(&args.model)),
        input_size: 0,
        ep_available,
        ep_registered: false,
        ep_error,
        session_created: false,
        coverage,
        session_create_ms,
        first_run_ms: 0.0,
        latency: Summary::default(),
        throughput_ips: 0.0,
        burst_cpu_percent: 0.0,
        sustained: None,
        peak_rss_mb: 0.0,
        top_detection: None,
        dog_found: None,
        args,
    }
}

/// Session options shared by every variant; ORT log lines are collected into `sink`.
fn session_builder(
    environment: &ort::environment::Environment,
    args: &Args,
    sink: Arc<Mutex<Vec<String>>>,
) -> Result<SessionBuilder> {
    let echo = args.verbose_ort;
    let fail = |e: ort::Error<SessionBuilder>| anyhow!("configuring the session: {e}");
    // ort rc.15 defaults every session to AutoDevicePolicy::MaxEfficiency, which on macOS silently
    // registers CoreML (NeuralNetwork format) even when no EP is asked for. PreferCPU disables the
    // auto-selection; an explicitly registered EP still takes precedence.
    let mut builder = Session::builder(environment)?
        .with_auto_device(AutoDevicePolicy::PreferCPU)
        .map_err(fail)?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(fail)?
        .with_log_level(LogLevel::Verbose)
        .map_err(fail)?
        .with_logger(Arc::new(
            move |level, category, _id, location, message: &str| {
                if echo {
                    eprintln!("[ort {level:?} {category} {location}] {message}");
                }
                if let Ok(mut lines) = sink.lock() {
                    lines.push(message.to_owned());
                }
            },
        ))
        .map_err(fail)?;
    if args.threads > 0 {
        builder = builder.with_intra_threads(args.threads).map_err(fail)?;
    }
    Ok(builder)
}

/// Registers `CoreML` with `error_on_failure`, so a failed registration is reported instead of
/// silently falling back to CPU. Returns (variant label, EP compiled in, registration error).
#[cfg(target_os = "macos")]
fn register_coreml(args: &Args, builder: &mut SessionBuilder) -> (String, bool, Option<String>) {
    use ort::ep::coreml::{ComputeUnits, ModelFormat};
    use ort::ep::{self, ExecutionProvider};

    let (format, format_label) = match args.coreml_format {
        CoremlFormat::Mlprogram => (ModelFormat::MLProgram, "mlprogram"),
        CoremlFormat::Neuralnetwork => (ModelFormat::NeuralNetwork, "nn"),
    };
    let (units, units_label) = match args.coreml_units {
        CoremlUnits::All => (ComputeUnits::All, "all"),
        CoremlUnits::CpuGpu => (ComputeUnits::CPUAndGPU, "cpu-gpu"),
        CoremlUnits::CpuAne => (ComputeUnits::CPUAndNeuralEngine, "cpu-ane"),
        CoremlUnits::Cpu => (ComputeUnits::CPUOnly, "cpu"),
    };
    let available = ep::CoreML::is_available().unwrap_or(false);
    let dispatch = ep::CoreML::default()
        .with_model_format(format)
        .with_compute_units(units)
        .with_static_input_shapes(true)
        .build()
        .error_on_failure();
    let error = dispatch.register(builder).err().map(|e| e.to_string());
    (
        format!("coreml-{format_label}-{units_label}"),
        available,
        error,
    )
}

#[cfg(not(target_os = "macos"))]
fn register_coreml(_args: &Args, _builder: &mut SessionBuilder) -> (String, bool, Option<String>) {
    (
        "coreml".to_owned(),
        false,
        Some("CoreML is only built on macOS".to_owned()),
    )
}

/// Pulls ORT's `CoreML` capability summary out of the captured log, e.g.
/// `CoreMLExecutionProvider::GetCapability, number of partitions supported by CoreML: 3 number of
/// nodes in the graph: 1500 number of nodes supported by CoreML: 1400`.
fn parse_coverage(log: &[String]) -> Coverage {
    let lines: Vec<String> = log
        .iter()
        .filter(|l| l.contains("supported by CoreML"))
        .cloned()
        .collect();
    // The EP runs GetCapability more than once (before and after graph optimisation); the last
    // one describes the graph that actually executes.
    let last = lines.last().map(String::as_str).unwrap_or_default();
    Coverage {
        partitions: number_after(last, "number of partitions supported by CoreML:"),
        graph_nodes: number_after(last, "number of nodes in the graph:"),
        coreml_nodes: number_after(last, "number of nodes supported by CoreML:"),
        lines,
    }
}

fn number_after(text: &str, key: &str) -> Option<u64> {
    let rest = &text[text.find(key)? + key.len()..];
    rest.split_whitespace()
        .next()?
        .trim_end_matches(',')
        .parse()
        .ok()
}

fn input_size(session: &Session) -> Result<usize> {
    let input = session.inputs().first().context("model has no inputs")?;
    let shape = input
        .dtype()
        .tensor_shape()
        .context("input is not a tensor")?;
    match shape.as_ref() {
        [1, 3, h, w] if h == w && *h > 0 => Ok(usize::try_from(*h)?),
        other => bail!("expected a static [1,3,R,R] input, got {other:?}"),
    }
}

/// RGB, stretched to `size` x `size` (bilinear), /255, `ImageNet` mean/std, NCHW (see `MODELS.md`).
fn load_input(image: Option<&Path>, size: usize) -> Result<Vec<f32>> {
    let edge = u32::try_from(size)?;
    let rgb = match image {
        Some(path) => image::open(path)
            .with_context(|| format!("reading {}", path.display()))?
            .resize_exact(edge, edge, image::imageops::FilterType::Triangle)
            .to_rgb8(),
        None => image::RgbImage::from_pixel(edge, edge, image::Rgb([128, 128, 128])),
    };
    let plane = size * size;
    let mut data = vec![0f32; 3 * plane];
    for (i, pixel) in rgb.pixels().enumerate() {
        for c in 0..3 {
            data[c * plane + i] = (f32::from(pixel[c]) / 255.0 - MEAN[c]) / STD[c];
        }
    }
    Ok(data)
}

/// One inference; returns the highest-scoring (query, class) pair.
fn infer(session: &mut Session, input: &[f32], size: usize) -> Result<Option<Detection>> {
    let tensor = Tensor::from_array(([1, 3, size, size], input.to_vec()))?;
    let outputs = session.run(ort::inputs!["input" => tensor])?;
    let (_, boxes) = outputs["dets"].try_extract_tensor::<f32>()?;
    let (shape, logits) = outputs["labels"].try_extract_tensor::<f32>()?;
    let classes = usize::try_from(*shape.last().context("labels has no dims")?)?;
    let best = logits
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .map(|(i, &logit)| (i / classes, i % classes, logit));
    Ok(best.map(|(query, class_id, logit)| {
        let scale = size as f32;
        let b = &boxes[query * 4..query * 4 + 4];
        Detection {
            class_id,
            score: 1.0 / (1.0 + (-logit).exp()),
            bbox: [
                (b[0] - b[2] / 2.0) * scale,
                (b[1] - b[3] / 2.0) * scale,
                (b[0] + b[2] / 2.0) * scale,
                (b[1] + b[3] / 2.0) * scale,
            ],
        }
    }))
}

/// Paces inferences at streams x fps on one session for `duration` seconds. A deadline miss is an
/// inference that finishes after the next frame is due.
fn sustain(session: &mut Session, input: &[f32], size: usize, args: &Args) -> Result<Sustained> {
    let hz = f64::from(args.streams * args.fps);
    let period = Duration::from_secs_f64(1.0 / hz);
    let total = Duration::from_secs(args.duration);
    let mut latencies = Vec::new();
    let mut misses = 0;
    let cpu = CpuClock::start();
    let start = Instant::now();
    let mut due = start;
    while due.duration_since(start) < total {
        let now = Instant::now();
        if due > now {
            std::thread::sleep(due - now);
        }
        let t = Instant::now();
        infer(session, input, size)?;
        latencies.push(ms(t.elapsed()));
        due += period;
        if Instant::now() > due {
            misses += 1;
        }
    }
    let wall = start.elapsed();
    Ok(Sustained {
        target_hz: hz,
        duration_s: wall.as_secs_f64(),
        inferences: latencies.len(),
        deadline_misses: misses,
        latency: Summary::of(&latencies),
        cpu_percent: cpu.percent_since(wall),
    })
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn model_stem(path: &Path) -> String {
    path.file_stem()
        .map_or_else(|| "model".to_owned(), |s| s.to_string_lossy().into_owned())
}

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(program)
        .args(args)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn print_report(r: &Report) {
    println!("== {} ({}x{}) ==", r.variant, r.input_size, r.input_size);
    println!(
        "ep available={} registered={} error={}",
        r.ep_available,
        r.ep_registered,
        r.ep_error.as_deref().unwrap_or("-")
    );
    if let (Some(p), Some(n), Some(c)) = (
        r.coverage.partitions,
        r.coverage.graph_nodes,
        r.coverage.coreml_nodes,
    ) {
        println!("coreml coverage: {c}/{n} nodes in {p} partitions");
    }
    println!(
        "session create {:.0} ms, first run {:.1} ms",
        r.session_create_ms, r.first_run_ms
    );
    let l = &r.latency;
    println!(
        "burst: p50 {:.2} p95 {:.2} p99 {:.2} mean {:.2} ms, {:.1} inf/s, cpu {:.0}%",
        l.p50, l.p95, l.p99, l.mean, r.throughput_ips, r.burst_cpu_percent
    );
    if let Some(s) = &r.sustained {
        println!(
            "sustained {} Hz x {:.0} s: {} inferences, {} misses, p50 {:.2} p95 {:.2} ms, cpu {:.1}%",
            s.target_hz,
            s.duration_s,
            s.inferences,
            s.deadline_misses,
            s.latency.p50,
            s.latency.p95,
            s.cpu_percent
        );
    }
    println!("peak rss {:.0} MB", r.peak_rss_mb);
    if let Some(d) = &r.top_detection {
        println!(
            "top detection: class {} score {:.3} bbox {:?} (dog found: {:?})",
            d.class_id, d.score, d.bbox, r.dog_found
        );
    }
}

fn write_report(r: &Report) -> Result<()> {
    std::fs::create_dir_all(&r.args.out_dir)?;
    let path = r
        .args
        .out_dir
        .join(format!("{}-{}.json", r.timestamp, r.variant));
    std::fs::write(&path, serde_json::to_vec_pretty(r)?)?;
    println!("wrote {}", path.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_coreml_capability_line() {
        let log = vec![
            "unrelated".to_owned(),
            "CoreMLExecutionProvider::GetCapability, number of partitions supported by CoreML: 5 \
             number of nodes in the graph: 1656 number of nodes supported by CoreML: 1500"
                .to_owned(),
        ];
        let c = parse_coverage(&log);
        assert_eq!(
            (c.partitions, c.graph_nodes, c.coreml_nodes),
            (Some(5), Some(1656), Some(1500))
        );
    }

    #[test]
    fn missing_coverage_is_none() {
        let c = parse_coverage(&[]);
        assert!(c.partitions.is_none() && c.lines.is_empty());
    }

    #[test]
    fn grey_input_is_normalised_nchw() {
        let data = load_input(None, 2).unwrap();
        assert_eq!(data.len(), 12);
        let expected_r = (128.0 / 255.0 - MEAN[0]) / STD[0];
        assert!((data[0] - expected_r).abs() < 1e-6);
        let expected_b = (128.0 / 255.0 - MEAN[2]) / STD[2];
        assert!((data[8] - expected_b).abs() < 1e-6);
    }

    #[test]
    fn rejects_zero_fps_and_streams_at_parse_time() {
        let base = ["inference-bench", "--model", "m.onnx"];
        for flag in ["--fps", "--streams"] {
            let err = Args::try_parse_from(base.iter().copied().chain([flag, "0"]));
            assert!(err.is_err(), "{flag} 0 must be rejected");
        }
        assert!(Args::try_parse_from(base.iter().copied().chain(["--fps", "5"])).is_ok());
    }
}
