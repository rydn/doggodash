//! Start-up and shutdown of the whole daemon.
//!
//! [`Daemon::start`] opens the spool, starts the pipeline thread, the audio thread (when the
//! daemon has an audio config), the `dd-embed` thread (when it has a loadable embedder), the hub task and the loopback listener. [`Daemon::shutdown`] (on
//! SIGTERM, SIGINT or when Node dies) ends every track and bark episode with reason `shutdown`,
//! stops every ffmpeg, spools and `fsync`s what is left and stops the server, well inside Node's
//! 8 s stop timeout.
//!
//! Orphan safety: [`wait_for_stop`] also returns when the parent pid changes (Node died and the
//! daemon was reparented), so no daemon outlives its Node.

use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use dd_vision::embed::behaviour::BehaviourHead;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::audio::{AudioOptions, AudioPipeline, TaggerSlot, audio_model_info};
use crate::auth::Auth;
use crate::behaviour::{BehaviourWorker, load_head};
use crate::config::ModelConfig;
use crate::embed::{EmbedMonitor, EmbedPipeline, EmbedSlot};
use crate::health::{CameraSnapshot, HealthState, ep_status};
use crate::pipeline::{DetectorSlot, Outbox, Pipeline, PipelineOptions};
use crate::protocol::{CameraState, ConfigUpdate, EmbedModelInfo, EmbedState, EpStatus, ModelInfo};
use crate::server::{AppState, HUB_CHANNEL, Hub, HubIn, router};
use crate::spool::{Spool, SpoolLimits};

/// How long shutdown may take before the daemon gives up waiting (Node kills it after 8 s).
pub const SHUTDOWN_BUDGET: Duration = Duration::from_secs(5);
/// Parent pid poll interval.
pub const PARENT_POLL: Duration = Duration::from_secs(1);

/// Everything the daemon is built from.
pub struct DaemonParts {
    pub port: u16,
    pub token: String,
    pub spool_dir: PathBuf,
    pub model: ModelInfo,
    pub detector: DetectorSlot,
    pub runtime: ConfigUpdate,
    pub pipeline: PipelineOptions,
    /// Bark detection; `None` when the config has no audio block (no audio at all).
    pub audio: Option<AudioParts>,
    /// Identity embeddings; `None` when the config has no embedder block.
    pub embed: Option<EmbedParts>,
}

/// The embedder's parts.
pub struct EmbedParts {
    /// The embedder, or the health state and reason why there is none.
    pub slot: EmbedSlot,
    /// Where crop JPEGs are written.
    pub crop_dir: PathBuf,
    /// The optional behaviour head (`embedder.behaviourHead`), loaded once the embedder and
    /// pose model are, against them.
    pub behaviour_head: Option<ModelConfig>,
}

/// What [`start_embed`] started and announces.
#[derive(Default)]
struct EmbedStarted {
    pipeline: Option<EmbedPipeline>,
    /// `hello.embedModel` and `hello.poseModel`.
    embed_model: Option<EmbedModelInfo>,
    pose_model: Option<ModelInfo>,
    /// The behaviour head, when configured and accepted.
    head: Option<BehaviourHead>,
}

/// The audio pipeline's parts.
pub struct AudioParts {
    /// The tagger, or why it failed to load (cameras report `no_model`).
    pub tagger: TaggerSlot,
    pub options: AudioOptions,
}

pub struct Daemon {
    pub addr: SocketAddr,
    pub boot_id: Uuid,
    pipeline: Option<Pipeline>,
    audio: Option<AudioPipeline>,
    embed: Option<EmbedPipeline>,
    hub_tx: mpsc::Sender<HubIn>,
    hub: JoinHandle<()>,
    server: JoinHandle<()>,
    stop_server: Option<oneshot::Sender<()>>,
}

impl Daemon {
    /// Must be called inside a tokio runtime.
    pub async fn start(parts: DaemonParts) -> anyhow::Result<Self> {
        let settings = &parts.runtime.settings;
        let limits = SpoolLimits::new(settings.spool_max_mb, settings.spool_max_age_days);
        let spool = Spool::open(&parts.spool_dir, limits)?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, parts.port)).await?;
        let addr = listener.local_addr()?;

        let boot_id = Uuid::now_v7();
        let ep = match &parts.detector {
            Ok(d) => ep_status(&d.info().ep),
            Err(e) => ep_status(&dd_vision::detector::EpStatus::none(e.clone())),
        };
        let health = HealthState::new(ep, boot_id, now_ms());
        // Known before the pipeline thread reports, so an early `hello` lists every camera.
        health.set_cameras(
            parts
                .runtime
                .cameras
                .iter()
                .map(|c| CameraSnapshot::new(&c.camera_id, CameraState::Starting))
                .collect(),
        );
        let (hub_tx, hub_rx) = mpsc::channel(HUB_CHANNEL);
        let outbox = Outbox::new(hub_tx.clone());
        let dropped = outbox.dropped_updates();
        let audio_runtime = parts.audio.as_ref().map(|_| parts.runtime.clone());
        let mut pipeline_options = parts.pipeline;
        let started = match parts.embed {
            None => EmbedStarted::default(),
            Some(e) => start_embed(
                e,
                parts.runtime.settings.embed.enabled,
                &health,
                &outbox,
                &mut pipeline_options,
            )?,
        };
        let pipeline = Pipeline::start(
            parts.detector,
            parts.runtime,
            pipeline_options,
            outbox.clone(),
            health.clone(),
        )?;
        let mut hub = Hub::new(
            spool,
            pipeline.handle(),
            health.clone(),
            parts.model,
            dropped,
        )
        .with_embed(started.embed_model);
        hub.pose_model = started.pose_model;
        if let Some(head) = started.head {
            hub = hub.with_behaviour(BehaviourWorker::start(head, hub_tx.clone())?);
        }
        let embed = started.pipeline;
        let audio = match (parts.audio, audio_runtime) {
            (Some(audio), Some(runtime)) => {
                let model = audio
                    .tagger
                    .as_ref()
                    .ok()
                    .map(|t| audio_model_info(t.info()));
                let audio = AudioPipeline::start(
                    runtime,
                    audio.tagger,
                    audio.options,
                    outbox,
                    health.clone(),
                )?;
                hub = hub.with_audio(audio.handle(), model);
                Some(audio)
            }
            _ => None,
        };
        let hub = tokio::spawn(hub.run(hub_rx));

        let state = AppState::new(Auth::new(&parts.token, addr.port()), hub_tx.clone(), health);
        let app = router(state);
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let serve = axum::serve(listener, app).with_graceful_shutdown(async {
                let _ = stop_rx.await;
            });
            if let Err(e) = serve.await {
                tracing::error!(error = %e, "server failed");
            }
        });
        tracing::info!(%addr, %boot_id, "dd-daemon listening");
        Ok(Self {
            addr,
            boot_id,
            pipeline: Some(pipeline),
            audio,
            embed,
            hub_tx,
            hub,
            server,
            stop_server: Some(stop_tx),
        })
    }

    /// Ends tracks and bark episodes (`shutdown`), stops ffmpeg, flushes and `fsync`s the spool,
    /// stops the server.
    pub async fn shutdown(mut self) {
        let budget = tokio::time::Instant::now() + SHUTDOWN_BUDGET;
        // Vision and audio stop in parallel; both finish before the hub drains the spool.
        let audio = self
            .audio
            .take()
            .map(|audio| tokio::task::spawn_blocking(move || audio.shutdown()));
        if let Some(pipeline) = self.pipeline.take() {
            let join = tokio::task::spawn_blocking(move || pipeline.shutdown());
            if tokio::time::timeout_at(budget, join).await.is_err() {
                tracing::error!("pipeline did not stop in time");
            }
        }
        if let Some(join) = audio
            && tokio::time::timeout_at(budget, join).await.is_err()
        {
            tracing::error!("audio pipeline did not stop in time");
        }
        // The pipeline dropped its link: the embed thread drains its queue and exits.
        if let Some(embed) = self.embed.take() {
            let join = tokio::task::spawn_blocking(move || embed.join());
            if tokio::time::timeout_at(budget, join).await.is_err() {
                tracing::error!("embed thread did not stop in time");
            }
        }
        let (done_tx, done_rx) = oneshot::channel();
        if self.hub_tx.send(HubIn::Shutdown(done_tx)).await.is_ok()
            && tokio::time::timeout_at(budget, done_rx).await.is_err()
        {
            tracing::error!("spool flush did not finish in time");
        }
        if let Some(stop) = self.stop_server.take() {
            let _ = stop.send(());
        }
        // Open WebSockets keep graceful shutdown waiting; do not wait past the budget for them.
        let _ = tokio::time::timeout_at(budget, &mut self.server).await;
        self.server.abort();
        self.hub.abort();
        tracing::info!("dd-daemon stopped");
    }
}

/// Starts the `dd-embed` thread when the embedder loaded and links it to the pipeline; reports
/// the embedder's state in health either way. Returns the thread, `hello.embedModel` and
/// `hello.poseModel`, and the behaviour head when one is configured and fits the loaded models
/// (otherwise logged; everything else runs on).
fn start_embed(
    parts: EmbedParts,
    enabled: bool,
    health: &HealthState,
    outbox: &Outbox,
    pipeline: &mut PipelineOptions,
) -> std::io::Result<EmbedStarted> {
    match parts.slot {
        Ok(loaded) => {
            let model = loaded.model_info();
            let pose_model = loaded.pose_model_info();
            let head = parts.behaviour_head.as_ref().and_then(|cfg| {
                let (embedder, pose) = loaded.head_inputs();
                match load_head(cfg, &embedder, pose.as_ref()) {
                    Ok(h) => Some(h),
                    Err(e) => {
                        tracing::warn!(error = %e, "behaviour head unavailable");
                        None
                    }
                }
            });
            let monitor = EmbedMonitor::new(EmbedState::Ready, loaded.head_error.clone());
            monitor.set_enabled(enabled);
            health.set_embed(Arc::clone(&monitor));
            let (embed, link) =
                EmbedPipeline::start(loaded, parts.crop_dir, outbox.clone(), monitor)?;
            pipeline.embed = Some(link);
            Ok(EmbedStarted {
                pipeline: Some(embed),
                embed_model: Some(model),
                pose_model,
                head,
            })
        }
        Err((state, reason)) => {
            let monitor = EmbedMonitor::new(state, Some(reason));
            monitor.set_enabled(enabled);
            health.set_embed(monitor);
            if parts.behaviour_head.is_some() {
                tracing::warn!("behaviour head unavailable: no embedder");
            }
            Ok(EmbedStarted::default())
        }
    }
}

fn now_ms() -> u64 {
    u64::try_from(dd_ingest::clock::now_ms()).unwrap_or(0)
}

/// EP status for a detector that failed to load.
pub fn failed_ep(error: &str) -> EpStatus {
    ep_status(&dd_vision::detector::EpStatus::none(error))
}

/// Why the daemon stops.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    Sigterm,
    Sigint,
    ParentGone,
}

/// Resolves on SIGTERM, SIGINT or a parent pid change.
pub async fn wait_for_stop() -> std::io::Result<StopReason> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    let parent = std::os::unix::process::parent_id();
    let mut poll = tokio::time::interval(PARENT_POLL);
    loop {
        tokio::select! {
            _ = term.recv() => return Ok(StopReason::Sigterm),
            _ = int.recv() => return Ok(StopReason::Sigint),
            _ = poll.tick() => {
                if parent_gone(parent, std::os::unix::process::parent_id()) {
                    return Ok(StopReason::ParentGone);
                }
            }
        }
    }
}

/// The parent changed (reparented to launchd/init). A daemon started directly by pid 1 is
/// never considered orphaned.
pub const fn parent_gone(initial: u32, now: u32) -> bool {
    initial != 1 && now != initial
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_change_means_gone_unless_started_by_init() {
        assert!(!parent_gone(4242, 4242));
        assert!(parent_gone(4242, 1));
        assert!(!parent_gone(1, 1));
    }

    #[test]
    fn failed_ep_reports_none_with_the_error() {
        let ep = failed_ep("model hash mismatch: x");
        assert_eq!(ep.active, crate::protocol::ActiveEp::None);
        assert_eq!(ep.error.as_deref(), Some("model hash mismatch: x"));
    }
}
