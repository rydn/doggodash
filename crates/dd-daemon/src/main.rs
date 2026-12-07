//! The `DoggoDash` analytics daemon binary: `dd-daemon --config <data_dir>/run/dd-daemon.json`,
//! with the bearer token in the `DD_DAEMON_TOKEN` environment variable. Supervised by Node; logs
//! to stderr; exits 0 after SIGTERM, SIGINT or when Node dies, 1 on a start-up failure and 2 on
//! an unusable config or token.

use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use dd_audio::model::{HeadConfig, Tagger, ToneTagger, YamnetConfig, YamnetTagger};
use dd_daemon::audio::{AudioOptions, TaggerSlot, rtsp_audio_input};
use dd_daemon::auth::MIN_TOKEN_LEN;
use dd_daemon::config::{AudioDaemonConfig, DaemonConfig, TaggerConfig};
use dd_daemon::embed::load_embedder;
use dd_daemon::lifecycle::{AudioParts, Daemon, DaemonParts, EmbedParts, wait_for_stop};
use dd_daemon::pipeline::{DetectorSlot, PipelineOptions, rtsp_input, rtsp_main_input};
use dd_daemon::protocol::{ModelInfo, ModelInput};
use dd_vision::detector::Detector;
use dd_vision::rfdetr::{RfDetr, RfDetrConfig};
use tracing_subscriber::EnvFilter;

/// Name of the environment variable holding the bearer token.
const TOKEN_ENV: &str = "DD_DAEMON_TOKEN";

#[derive(Debug, Parser)]
#[command(name = "dd-daemon", version, about = "DoggoDash analytics daemon")]
struct Args {
    /// The config file Node writes (`<data_dir>/run/dd-daemon.json`).
    #[arg(long)]
    config: PathBuf,
}

fn main() -> ExitCode {
    let args = Args::parse();
    let config = match DaemonConfig::load(&args.config) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("dd-daemon: {e}");
            return ExitCode::from(2);
        }
    };
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .json()
        .with_target(false)
        .with_env_filter(EnvFilter::new(format!(
            "{level},ort=warn",
            level = config.log_level.as_str()
        )))
        .init();
    let token = match std::env::var(TOKEN_ENV) {
        Ok(t) if t.len() >= MIN_TOKEN_LEN => t,
        _ => {
            tracing::error!("{TOKEN_ENV} is missing or shorter than {MIN_TOKEN_LEN} characters");
            return ExitCode::from(2);
        }
    };
    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        port = config.listen.port,
        cameras = config.runtime.cameras.len(),
        "dd-daemon starting"
    );
    let detector = load_detector(&config);
    let tagger = config.audio.as_ref().map(load_tagger);
    // Its own ort session (CPU unless `ep: auto`); a failure leaves vision and audio running.
    let embed = config.embedder.as_ref().map(|e| EmbedParts {
        slot: load_embedder(e, &config.coreml_cache_dir),
        crop_dir: e.crop_dir.clone(),
        behaviour_head: e.behaviour_head.clone(),
    });
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "tokio runtime");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(run(config, token, detector, tagger, embed))
}

async fn run(
    config: DaemonConfig,
    token: String,
    detector: DetectorSlot,
    tagger: Option<TaggerSlot>,
    embed: Option<EmbedParts>,
) -> ExitCode {
    let parts = DaemonParts {
        port: config.listen.port,
        token,
        spool_dir: config.spool_dir.clone(),
        model: ModelInfo {
            name: config.model_name(),
            sha256: config.model.sha256.clone(),
            input: ModelInput {
                width: dd_ingest::SUB_OUTPUT.width,
                height: dd_ingest::SUB_OUTPUT.height,
            },
        },
        detector,
        runtime: config.runtime.clone(),
        pipeline: PipelineOptions::new(rtsp_input(config.ffmpeg.clone(), config.hwaccel))
            .with_main(
                rtsp_main_input(config.ffmpeg.clone(), config.main_hwaccel),
                config.main_on_cpu,
            ),
        audio: tagger.map(|tagger| AudioParts {
            tagger,
            options: AudioOptions::new(rtsp_audio_input(config.ffmpeg.clone())),
        }),
        embed,
    };
    let daemon = match Daemon::start(parts).await {
        Ok(d) => d,
        Err(e) => {
            tracing::error!(error = %e, "dd-daemon failed to start");
            return ExitCode::FAILURE;
        }
    };
    match wait_for_stop().await {
        Ok(reason) => tracing::info!(?reason, "dd-daemon stopping"),
        Err(e) => tracing::error!(error = %e, "signal handling failed, stopping"),
    }
    daemon.shutdown().await;
    ExitCode::SUCCESS
}

/// Loads RF-DETR: CPU session at once, `CoreML` compiled in the background (dd-vision). A load
/// error is reported (`ep.active = none`) and the daemon keeps running without detection.
fn load_detector(config: &DaemonConfig) -> DetectorSlot {
    let mut rf = RfDetrConfig::new(&config.model.path);
    rf.model_sha256 = Some(config.model.sha256.clone());
    rf.ep = config.ep;
    rf.coreml_cache_root = Some(config.coreml_cache_dir.clone());
    rf.session.intra_threads = config.intra_threads();
    match RfDetr::load(&rf) {
        Ok(d) => {
            let info = d.info();
            tracing::info!(model = %info.name, ep = ?info.ep.active, coreml = ?info.ep.coreml, "detector loaded");
            Ok(Box::new(d) as Box<dyn Detector>)
        }
        Err(e) => {
            tracing::error!(error = %e, "detector unavailable, cameras report error");
            Err(e.to_string())
        }
    }
}

/// Loads the audio tagger (CPU session through dd-vision's ort environment; `YAMNet` is refused
/// unless its sha256 matches). A failure is reported (`audio.state no_model`, `audioModel`
/// null) and the daemon keeps running without audio.
fn load_tagger(audio: &AudioDaemonConfig) -> TaggerSlot {
    if let Err(e) = audio.validate() {
        tracing::error!(error = %e, "invalid audio config, audio off");
        return Err(e);
    }
    let tagger: Result<Box<dyn Tagger>, String> = match &audio.tagger {
        TaggerConfig::Yamnet { path, sha256 } => YamnetTagger::load(&YamnetConfig {
            path: path.clone(),
            sha256: sha256.clone(),
            head: audio.head.as_ref().map(|h| HeadConfig {
                path: h.path.clone(),
                sha256: h.sha256.clone(),
            }),
            intra_threads: audio.intra_threads(),
        })
        .map(|t| Box::new(t) as Box<dyn Tagger>)
        .map_err(|e| e.to_string()),
        TaggerConfig::Tone { marker_hz } => Ok(Box::new(ToneTagger::new(*marker_hz))),
    };
    match &tagger {
        Ok(t) => {
            let info = t.info();
            tracing::info!(tagger = %info.name, head = ?info.head.as_ref().map(|h| h.version), "audio tagger loaded");
        }
        Err(e) => tracing::error!(error = %e, "audio tagger unavailable, cameras report no_model"),
    }
    tagger
}
