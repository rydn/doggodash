//! The loopback HTTP + WebSocket server and the hub that connects it to the spool and the
//! pipeline.
//!
//! Routes (both behind [`crate::auth`]): `GET /v1/health` and `GET /v1/ws`. One WebSocket client
//! at a time: a new authenticated connection replaces the old one (closed with 1000).
//!
//! The hub is one tokio task that owns the spool and the current connection. It receives the
//! pipeline's messages, Node's messages and connection events through one channel and handles
//! them in order, so on every connect it sends `hello`, then the whole unacked replay, then a
//! `health` (which ends Node's replay phase), and only then live messages. Spooled bodies are
//! appended to the spool before they are sent. Every daemon frame is a JSON array of envelopes.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{Request, State};
use axum::http::HeaderMap;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::audio::{AudioCommand, AudioHandle};
use crate::auth::Auth;
use crate::behaviour::BehaviourWorker;
use crate::health::HealthState;
use crate::pipeline::{Command, PipelineHandle};
use crate::protocol::{
    AudioModelInfo, BehaviourHeadInfo, BehaviourStatus, DaemonEnvelope, DaemonFrame, DaemonMessage,
    EmbedModelInfo, Hello, ModelInfo, NodeMessage, PROTOCOL_VERSION,
};
use crate::spool::{Spool, SpoolLimits};

/// Capacity of the hub's input channel (design-1 s4).
pub const HUB_CHANNEL: usize = 1024;
/// Envelopes per replay frame (Node refuses frames over 64 MB; spooled lines are < 4 KB).
pub const REPLAY_BATCH: usize = 500;
/// Periodic `health` interval.
pub const HEALTH_EVERY: Duration = Duration::from_secs(10);
/// A client that does not take a frame for this long is dropped.
const SEND_TIMEOUT: Duration = Duration::from_secs(5);
const OUT_CHANNEL: usize = 64;

/// Everything the hub handles, in arrival order. Each message moves through the channel once,
/// so the size of the largest body (a `health` with every block) is not worth a box.
#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
pub enum HubIn {
    /// From the pipeline: spooled or live body.
    Event(DaemonMessage),
    /// From the connection `conn`.
    Node(u64, NodeMessage),
    Connected(u64, mpsc::Sender<Utf8Bytes>),
    Disconnected(u64),
    /// Sync the spool and stop; replies when done.
    Shutdown(oneshot::Sender<()>),
}

fn now_ms() -> u64 {
    u64::try_from(dd_ingest::clock::now_ms()).unwrap_or(0)
}

/// What the hub needs besides its channel.
pub struct Hub {
    pub spool: Spool,
    pub pipeline: PipelineHandle,
    pub health: HealthState,
    pub model: ModelInfo,
    /// `track.update`s the pipeline dropped (hub channel full).
    pub pipeline_dropped: Arc<AtomicU64>,
    /// The audio pipeline, `None` when the daemon has no audio config.
    pub audio: Option<AudioHandle>,
    /// `Hello.audioModel`: `None` without audio config or when the tagger failed to load.
    pub audio_model: Option<AudioModelInfo>,
    /// `Hello.embedModel`: `None` without an embedder config or when it failed to load.
    pub embed_model: Option<EmbedModelInfo>,
    /// `Hello.poseModel`: `None` without a pose model or when it failed to load.
    pub pose_model: Option<ModelInfo>,
    /// `Hello.behaviourHead`: `None` while no behaviour head is loaded.
    pub behaviour_head: Option<BehaviourHeadInfo>,
    /// Scores `behaviour.score` requests off the hub; `None` without a behaviour head.
    behaviour: Option<BehaviourWorker>,
    conn: Option<(u64, mpsc::Sender<Utf8Bytes>)>,
}

impl Hub {
    pub fn new(
        spool: Spool,
        pipeline: PipelineHandle,
        health: HealthState,
        model: ModelInfo,
        pipeline_dropped: Arc<AtomicU64>,
    ) -> Self {
        Self {
            spool,
            pipeline,
            health,
            model,
            pipeline_dropped,
            audio: None,
            audio_model: None,
            embed_model: None,
            pose_model: None,
            behaviour_head: None,
            behaviour: None,
            conn: None,
        }
    }

    /// Forwards config, pause and resume to the audio pipeline too, and announces its model.
    #[must_use]
    pub fn with_audio(mut self, audio: AudioHandle, model: Option<AudioModelInfo>) -> Self {
        self.audio = Some(audio);
        self.audio_model = model;
        self
    }

    /// Announces the embedder in `hello`.
    #[must_use]
    pub fn with_embed(mut self, model: Option<EmbedModelInfo>) -> Self {
        self.embed_model = model;
        self
    }

    /// Scores `behaviour.score` requests with this worker's head, and announces it in `hello`.
    #[must_use]
    pub fn with_behaviour(mut self, worker: BehaviourWorker) -> Self {
        self.behaviour_head = Some(worker.info().clone());
        self.behaviour = Some(worker);
        self
    }

    fn audio(&self, command: impl FnOnce() -> AudioCommand) {
        if let Some(audio) = &self.audio {
            audio.send(command());
        }
    }

    /// Runs until [`HubIn::Shutdown`] or until every sender is gone.
    pub async fn run(mut self, mut rx: mpsc::Receiver<HubIn>) {
        let mut fsync = tokio::time::interval(Duration::from_secs(1));
        let mut health = tokio::time::interval(HEALTH_EVERY);
        health.tick().await;
        let mut prune = tokio::time::interval(Duration::from_secs(3600));
        loop {
            tokio::select! {
                msg = rx.recv() => match msg {
                    None => break,
                    Some(HubIn::Shutdown(done)) => {
                        // Everything the pipeline sent before the shutdown is already handled.
                        while let Ok(m) = rx.try_recv() {
                            if let HubIn::Event(body) = m {
                                self.event(body).await;
                            }
                        }
                        self.sync();
                        self.conn = None;
                        let _ = done.send(());
                        return;
                    }
                    Some(m) => self.handle(m).await,
                },
                _ = fsync.tick() => self.sync(),
                _ = health.tick() => {
                    let h = self.health_message();
                    self.send_live(vec![live(h)]).await;
                }
                _ = prune.tick() => {
                    if let Err(e) = self.spool.prune_expired(now_ms()) {
                        tracing::error!(error = %e, "spool prune failed");
                    }
                }
            }
        }
        self.sync();
    }

    fn sync(&mut self) {
        if let Err(e) = self.spool.sync() {
            tracing::error!(error = %e, "spool fsync failed");
        }
    }

    fn health_message(&self) -> DaemonMessage {
        let mut spool = self.spool.health();
        spool.dropped_updates += self.pipeline_dropped.load(Ordering::Relaxed);
        DaemonMessage::Health(self.health.report(spool, now_ms()))
    }

    async fn handle(&mut self, msg: HubIn) {
        match msg {
            HubIn::Event(body) => self.event(body).await,
            HubIn::Node(conn, msg) => self.node(conn, msg).await,
            HubIn::Connected(conn, tx) => self.connected(conn, tx).await,
            HubIn::Disconnected(conn) => {
                if self.conn.as_ref().is_some_and(|(id, _)| *id == conn) {
                    tracing::info!(conn, "node disconnected");
                    self.conn = None;
                }
            }
            HubIn::Shutdown(_) => unreachable!("handled in run"),
        }
    }

    async fn event(&mut self, body: DaemonMessage) {
        if body.is_spooled() {
            if let Some(env) = self.spool.append(body, now_ms()) {
                self.send_live(vec![env]).await;
            }
        } else {
            self.send_live(vec![live(body)]).await;
        }
    }

    async fn node(&mut self, conn: u64, msg: NodeMessage) {
        if self.conn.as_ref().is_none_or(|(id, _)| *id != conn) {
            return;
        }
        match msg {
            NodeMessage::Ack(ack) => {
                if let Err(e) = self.spool.ack(ack.up_to_seq) {
                    tracing::error!(error = %e, "spool ack failed");
                }
            }
            NodeMessage::Config(update) => {
                self.spool.set_limits(SpoolLimits::new(
                    update.settings.spool_max_mb,
                    update.settings.spool_max_age_days,
                ));
                self.audio(|| AudioCommand::Config(update.clone()));
                self.pipeline.send(Command::Config(update));
            }
            NodeMessage::Pose(pose) => self.pipeline.send(Command::Pose(pose)),
            NodeMessage::Pause(pause) => {
                // Audio stops on its own thread; the vision `paused` reply does not wait for it.
                self.audio(|| AudioCommand::Pause(pause.camera_id.clone()));
                self.pipeline.send(Command::Pause(pause));
            }
            NodeMessage::Resume(resume) => {
                self.audio(|| AudioCommand::Resume(resume.camera_id.clone()));
                self.pipeline.send(Command::Resume(resume));
            }
            NodeMessage::BehaviourScore(request) => {
                // Scored on the `dd-behaviour` thread, which answers through the hub channel;
                // only refusals are answered here.
                let refused = match &self.behaviour {
                    Some(worker) => worker.submit(request).err(),
                    None => Some(crate::behaviour::check(&request).unwrap_or_else(|| {
                        crate::behaviour::refuse(
                            &request,
                            BehaviourStatus::NoHead,
                            "no behaviour head loaded".to_owned(),
                        )
                    })),
                };
                if let Some(reply) = refused {
                    self.send_live(vec![live(DaemonMessage::BehaviourResult(reply))])
                        .await;
                }
            }
        }
    }

    async fn connected(&mut self, conn: u64, tx: mpsc::Sender<Utf8Bytes>) {
        if self.conn.replace((conn, tx)).is_some() {
            tracing::info!(conn, "new node connection replaces the previous one");
        } else {
            tracing::info!(conn, "node connected");
        }
        let hello = DaemonMessage::Hello(Hello {
            protocol_version: PROTOCOL_VERSION,
            daemon_version: env!("CARGO_PKG_VERSION").to_owned(),
            boot_id: self.health.boot_id(),
            model: self.model.clone(),
            ep: self.health.ep(),
            cameras: self.health.camera_states(),
            audio_model: self.audio_model.clone(),
            embed_model: self.embed_model.clone(),
            pose_model: self.pose_model.clone(),
            behaviour_head: self.behaviour_head.clone(),
        });
        if !self.send_live(vec![live(hello)]).await {
            return;
        }
        let mut replayed = 0usize;
        let mut cursor = None;
        loop {
            let (batch, next) = match self.spool.replay_batch(cursor, REPLAY_BATCH) {
                Ok(r) => r,
                Err(e) => {
                    tracing::error!(error = %e, "reading the spool for the replay failed");
                    break;
                }
            };
            replayed += batch.len();
            if !batch.is_empty() && !self.send_live(batch).await {
                return;
            }
            match next {
                Some(c) => cursor = Some(c),
                None => break,
            }
        }
        if replayed > 0 {
            tracing::info!(conn, replayed, "spool replayed");
        }
        let h = self.health_message();
        self.send_live(vec![live(h)]).await;
    }

    /// Sends one frame to the current client. False (and the client dropped) when it is gone
    /// or does not take the frame in time.
    async fn send_live(&mut self, envelopes: Vec<DaemonEnvelope>) -> bool {
        let Some((conn, tx)) = &self.conn else {
            return false;
        };
        let text = match serde_json::to_string(&DaemonFrame(envelopes)) {
            Ok(t) => t,
            Err(e) => {
                tracing::error!(error = %e, "serialising a frame failed");
                return false;
            }
        };
        if let Err(e) = tx.send_timeout(text.into(), SEND_TIMEOUT).await {
            tracing::warn!(conn, error = %e, "node connection not taking frames, dropped");
            self.conn = None;
            return false;
        }
        true
    }
}

fn live(body: DaemonMessage) -> DaemonEnvelope {
    DaemonEnvelope {
        seq: None,
        id: Uuid::now_v7(),
        ts_ms: now_ms(),
        body,
    }
}

#[derive(Clone)]
pub struct AppState {
    pub auth: Arc<Auth>,
    pub hub: mpsc::Sender<HubIn>,
    pub health: HealthState,
    pub next_conn: Arc<AtomicU64>,
}

impl AppState {
    pub fn new(auth: Auth, hub: mpsc::Sender<HubIn>, health: HealthState) -> Self {
        Self {
            auth: Arc::new(auth),
            hub,
            health,
            next_conn: Arc::new(AtomicU64::new(1)),
        }
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/v1/health", get(health_route))
        .route("/v1/ws", get(ws_route))
        .layer(middleware::from_fn_with_state(state.clone(), require_auth))
        .with_state(state)
}

async fn require_auth(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if let Err(refusal) = state.auth.check(request.headers()) {
        tracing::warn!(path = %request.uri().path(), status = %refusal.status(), "request refused");
        return refusal.status().into_response();
    }
    next.run(request).await
}

async fn health_route(State(state): State<AppState>) -> Response {
    Json(state.health.http(now_ms())).into_response()
}

async fn ws_route(
    State(state): State<AppState>,
    _headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let conn = state.next_conn.fetch_add(1, Ordering::Relaxed);
    ws.on_upgrade(move |socket| client(socket, conn, state.hub))
}

/// One client connection: frames from the hub out, Node messages in.
async fn client(socket: WebSocket, conn: u64, hub: mpsc::Sender<HubIn>) {
    let (out_tx, mut out_rx) = mpsc::channel::<Utf8Bytes>(OUT_CHANNEL);
    if hub.send(HubIn::Connected(conn, out_tx)).await.is_err() {
        return;
    }
    let (mut sink, mut stream) = socket.split();
    loop {
        tokio::select! {
            frame = out_rx.recv() => {
                let Some(text) = frame else {
                    // The hub dropped us: replaced by a newer connection or shutting down.
                    let _ = sink
                        .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                            code: 1000,
                            reason: "replaced".into(),
                        })))
                        .await;
                    break;
                };
                if sink.send(Message::Text(text)).await.is_err() {
                    break;
                }
            }
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<NodeMessage>(&text) {
                    Ok(msg) => {
                        if hub.send(HubIn::Node(conn, msg)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => tracing::warn!(conn, error = %e, "invalid message from node ignored"),
                },
                Some(Ok(Message::Binary(_))) => tracing::warn!(conn, "binary frame from node ignored"),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
            },
        }
    }
    let _ = hub.send(HubIn::Disconnected(conn)).await;
}
