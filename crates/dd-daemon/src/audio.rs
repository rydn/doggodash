//! The audio pipeline: one `dd-audio` thread for every camera, separate from the vision thread.
//!
//! Each camera whose audio should run has an [`AudioIngest`] (ffmpeg on the go2rtc loopback
//! `?audio` URL, 16 kHz mono, 100 ms chunks); all of them share one bounded chunk channel. The
//! thread owns the tagger (one CPU ort session, built through `dd_vision::session`, so the
//! process keeps ort's one environment) and one [`Analyser`] per camera. Its loop:
//! 1. waits up to 100 ms for chunks and runs them through the camera's analyser (DSP, gate,
//!    onsets), collecting the completed patches;
//! 2. scores the patches the gate let through in batches of at most [`MAX_BATCH`] across
//!    cameras, and hands every patch's result back in `seq` order (`None` for a gated one; an
//!    inference error counts as a negative window);
//! 3. turns the episode events into spooled `bark.start` / `bark.end` messages;
//! 4. applies Node's commands (config, pause, resume) and the readers' state changes;
//! 5. publishes per-camera [`AudioHealth`] every second.
//!
//! A camera's reader runs iff the camera is enabled, its effective `audio.enabled` is on, Node
//! gave an `audioInputUrl`, it is not paused for talk-back and the tagger loaded. Its state is
//! derived (off > `no_model` > off/no stream > paused > error > the reader's state) and every
//! change goes out as a spooled `audio.state`. Pause, disable, a URL change, a stream error and
//! shutdown end an open episode (`paused`, `disabled`, `stream_lost`, `shutdown`).

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender, SyncSender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use dd_audio::analyser::{Analyser, PendingPatch};
use dd_audio::dsp::{GateParams, MelSpec, Patch};
use dd_audio::episode::{self, EndReason, EpisodeEvent, EpisodeParams, EpisodeSummary};
use dd_audio::model::{Kind, KindScores, MAX_BATCH, TagOutput, Tagger, TaggerInfo};
use dd_ingest::clock::now_ms;
use dd_ingest::{
    AudioIngest, AudioIngestConfig, CommandSpec, EventSink, IngestEvent, IngestState, Input,
    PcmChunk, SupervisorTiming, audio_command,
};

use crate::health::{HealthState, model_ep, percentile};
use crate::pipeline::Outbox;
use crate::protocol::{
    AudioHealth, AudioModelInfo, AudioSettings, AudioState, AudioStateChange, BarkEnd,
    BarkEndReason, BarkKind, BarkStart, CameraConfig, ConfigUpdate, DaemonMessage, KindPeaks,
    WindowScores,
};

/// Chunks (100 ms each) queued between the readers and the thread, for all cameras.
pub const CHUNK_QUEUE: usize = 64;
/// Longest wait for chunks before commands are looked at.
const POLL: Duration = Duration::from_millis(100);
/// How often audio health is published.
const PUBLISH_EVERY: Duration = Duration::from_secs(1);
/// Inference times kept per camera for the percentiles.
pub const INFER_TIMES: usize = 200;
/// Failed inference calls in a row before the cameras report `error`.
pub const MAX_INFER_FAILURES: u32 = 10;

/// Builds the audio ffmpeg command for an `audioInputUrl`.
pub type AudioInputFactory = Arc<dyn Fn(&str) -> Result<CommandSpec, String> + Send + Sync>;

/// The production input: the loopback RTSP URL (`...?audio`, no credentials) read by `ffmpeg`.
pub fn rtsp_audio_input(ffmpeg: PathBuf) -> AudioInputFactory {
    Arc::new(move |url: &str| {
        let input = Input::rtsp(url).map_err(|e| e.to_string())?;
        Ok(audio_command(&ffmpeg, &input))
    })
}

#[derive(Clone)]
pub struct AudioOptions {
    pub input: AudioInputFactory,
    pub timing: SupervisorTiming,
}

impl AudioOptions {
    pub fn new(input: AudioInputFactory) -> Self {
        Self {
            input,
            timing: SupervisorTiming::default(),
        }
    }
}

/// The tagger, or why it could not be loaded (missing file, hash mismatch, bad head, ...).
pub type TaggerSlot = Result<Box<dyn Tagger>, String>;

/// `Hello.audioModel` for a loaded tagger.
pub fn audio_model_info(info: &TaggerInfo) -> AudioModelInfo {
    AudioModelInfo {
        name: info.name.clone(),
        sha256: info.sha256.clone(),
        head_version: info.head.as_ref().map(|h| h.version),
        head_sha256: info.head.as_ref().map(|h| h.sha256.clone()),
        ep: model_ep(info.ep, info.ep_error.clone()),
    }
}

/// What the `dd-audio` thread is asked to do.
#[derive(Debug)]
pub enum AudioCommand {
    Config(ConfigUpdate),
    /// Talk-back pause of a camera.
    Pause(String),
    Resume(String),
    /// From a reader's supervisor thread; `generation` filters out a stopped reader's events.
    Ingest {
        generation: u64,
        event: IngestEvent,
    },
    /// End every episode (`shutdown`), stop every reader, exit.
    Shutdown,
}

/// Sends commands to the `dd-audio` thread.
#[derive(Debug, Clone)]
pub struct AudioHandle {
    tx: Sender<AudioCommand>,
}

impl AudioHandle {
    pub fn send(&self, command: AudioCommand) {
        if self.tx.send(command).is_err() {
            tracing::debug!("audio pipeline gone, command dropped");
        }
    }
}

pub struct AudioPipeline {
    handle: AudioHandle,
    thread: Option<JoinHandle<()>>,
}

impl AudioPipeline {
    pub fn start(
        runtime: ConfigUpdate,
        tagger: TaggerSlot,
        options: AudioOptions,
        outbox: Outbox,
        health: HealthState,
    ) -> std::io::Result<Self> {
        let (tx, rx) = mpsc::channel();
        let handle = AudioHandle { tx };
        let worker_handle = handle.clone();
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let thread = thread::Builder::new()
            .name("dd-audio".into())
            .spawn(move || {
                let mut worker = Worker::new(tagger, options, outbox, health, worker_handle);
                worker.run(runtime, &rx, &ready_tx);
            })?;
        // Returns after the first publish (milliseconds: readers start on their own threads),
        // so the health that follows the first hello already has every camera's audio.
        let _ = ready_rx.recv();
        Ok(Self {
            handle,
            thread: Some(thread),
        })
    }

    pub fn handle(&self) -> AudioHandle {
        self.handle.clone()
    }

    /// Ends every episode with `shutdown` (spooled), stops every reader and joins the thread.
    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        if let Some(t) = self.thread.take() {
            self.handle.send(AudioCommand::Shutdown);
            if t.join().is_err() {
                tracing::error!("audio thread panicked");
            }
        }
    }
}

impl Drop for AudioPipeline {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The reader-derived part of a camera's audio state.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Feed {
    Starting,
    Listening,
    Error(String),
}

/// Reader counters carried over from stopped readers.
#[derive(Debug, Default, Clone, Copy)]
struct Base {
    chunks: u64,
    dropped: u64,
    restarts: u64,
    last_chunk_ms: Option<i64>,
}

struct Cam {
    id: String,
    /// The camera itself is enabled.
    enabled: bool,
    paused: bool,
    url: Option<String>,
    /// Effective audio settings.
    settings: AudioSettings,
    analyser: Analyser,
    ingest: Option<AudioIngest>,
    generation: u64,
    feed: Feed,
    /// The state last sent as `audio.state`.
    sent: Option<(AudioState, Option<String>)>,
    base: Base,
    infer_ms: VecDeque<f64>,
}

impl Cam {
    fn new(config: &CameraConfig, settings: AudioSettings, spec: &Arc<MelSpec>) -> Self {
        let analyser = Analyser::new(
            &config.camera_id,
            Arc::clone(spec),
            gate_params(&settings),
            episode_params(&settings),
        );
        Self {
            id: config.camera_id.clone(),
            enabled: config.enabled,
            paused: config.paused,
            url: config.audio_input_url.clone(),
            settings,
            analyser,
            ingest: None,
            generation: 0,
            feed: Feed::Starting,
            sent: None,
            base: Base::default(),
            infer_ms: VecDeque::with_capacity(INFER_TIMES),
        }
    }

    fn on(&self) -> bool {
        self.enabled && self.settings.enabled
    }

    fn record_infer(&mut self, ms: f64) {
        if self.infer_ms.len() == INFER_TIMES {
            self.infer_ms.pop_front();
        }
        self.infer_ms.push_back(ms);
    }

    fn health(&self, state: AudioState) -> AudioHealth {
        let live = self.ingest.as_ref().map(AudioIngest::stats);
        let analysed = self.analyser.stats();
        let mut sorted: Vec<f64> = self.infer_ms.iter().copied().collect();
        sorted.sort_by(f64::total_cmp);
        let last_chunk = self
            .base
            .last_chunk_ms
            .max(live.and_then(|s| s.last_chunk_ms));
        AudioHealth {
            state,
            chunks_in: self.base.chunks + live.map_or(0, |s| s.chunks),
            chunks_dropped: self.base.dropped + live.map_or(0, |s| s.dropped_chunks),
            restarts: self.base.restarts + live.map_or(0, |s| s.restarts),
            windows: analysed.windows,
            windows_gated: analysed.gated,
            infer_ms_p50: percentile(&sorted, 0.5),
            infer_ms_p95: percentile(&sorted, 0.95),
            level_dbfs_p50: analysed.level_dbfs_p50,
            // The floor means something once some audio was seen.
            floor_dbfs: analysed.level_dbfs_p50.map(|_| analysed.floor_db),
            last_chunk_ms: last_chunk.map(ts),
            open_episode: self.analyser.open_episode(),
        }
    }
}

#[derive(PartialEq, Eq)]
enum Flow {
    Continue,
    Stop,
}

struct Worker {
    cams: Vec<Cam>,
    tagger: Option<Box<dyn Tagger>>,
    tagger_error: Option<String>,
    tagger_name: String,
    head_version: Option<u32>,
    spec: Arc<MelSpec>,
    options: AudioOptions,
    outbox: Outbox,
    health: HealthState,
    handle: AudioHandle,
    chunk_tx: SyncSender<PcmChunk>,
    chunk_rx: Receiver<PcmChunk>,
    pending: Vec<PendingPatch>,
    events: Vec<EpisodeEvent>,
    /// Failed inference calls in a row, and the last error.
    infer_failures: u32,
    infer_error: Option<String>,
}

impl Worker {
    fn new(
        tagger: TaggerSlot,
        options: AudioOptions,
        outbox: Outbox,
        health: HealthState,
        handle: AudioHandle,
    ) -> Self {
        let (tagger, tagger_error) = match tagger {
            Ok(t) => (Some(t), None),
            Err(e) => (None, Some(e)),
        };
        let (tagger_name, head_version) = tagger.as_ref().map_or_else(
            || ("none".to_owned(), None),
            |t| {
                let info = t.info();
                (info.name.clone(), info.head.as_ref().map(|h| h.version))
            },
        );
        let (chunk_tx, chunk_rx) = mpsc::sync_channel(CHUNK_QUEUE);
        Self {
            cams: Vec::new(),
            tagger,
            tagger_error,
            tagger_name,
            head_version,
            spec: Arc::new(MelSpec::yamnet()),
            options,
            outbox,
            health,
            handle,
            chunk_tx,
            chunk_rx,
            pending: Vec::new(),
            events: Vec::new(),
            infer_failures: 0,
            infer_error: None,
        }
    }

    fn run(&mut self, runtime: ConfigUpdate, rx: &Receiver<AudioCommand>, ready: &SyncSender<()>) {
        self.apply_config(runtime);
        self.publish();
        let _ = ready.send(());
        let mut next_publish = Instant::now() + PUBLISH_EVERY;
        loop {
            if let Ok(chunk) = self.chunk_rx.recv_timeout(POLL) {
                self.on_chunk(&chunk);
                while let Ok(chunk) = self.chunk_rx.try_recv() {
                    self.on_chunk(&chunk);
                }
            }
            self.score();
            self.emit_events();
            loop {
                match rx.try_recv() {
                    Ok(command) => {
                        if self.handle_command(command) == Flow::Stop {
                            self.shutdown();
                            return;
                        }
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        self.shutdown();
                        return;
                    }
                }
            }
            if Instant::now() >= next_publish {
                self.publish();
                next_publish = Instant::now() + PUBLISH_EVERY;
            }
        }
    }

    fn cam_index(&self, camera_id: &str) -> Option<usize> {
        self.cams.iter().position(|c| c.id == camera_id)
    }

    fn handle_command(&mut self, command: AudioCommand) -> Flow {
        match command {
            AudioCommand::Shutdown => return Flow::Stop,
            AudioCommand::Config(update) => self.apply_config(update),
            AudioCommand::Pause(camera_id) => self.set_paused(&camera_id, true),
            AudioCommand::Resume(camera_id) => self.set_paused(&camera_id, false),
            AudioCommand::Ingest { generation, event } => self.ingest_event(generation, event),
        }
        self.publish();
        Flow::Continue
    }

    fn on_chunk(&mut self, chunk: &PcmChunk) {
        let Some(i) = self.cam_index(&chunk.camera_id) else {
            return;
        };
        let cam = &mut self.cams[i];
        // A stopped reader's leftovers.
        if cam.ingest.is_none() {
            return;
        }
        cam.analyser.push_chunk(
            chunk.start_ms,
            &chunk.samples,
            chunk.discontinuity,
            &mut self.pending,
            &mut self.events,
        );
    }

    /// Scores the pending patches (gated ones skip the tagger) and feeds every result back.
    fn score(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending);
        let mut results: Vec<Option<TagOutput>> = vec![None; pending.len()];
        let wanted: Vec<usize> = (0..pending.len()).filter(|&i| pending[i].infer).collect();
        let failures_before = self.infer_failures;
        if let Some(tagger) = self.tagger.as_mut() {
            for batch in wanted.chunks(MAX_BATCH) {
                let patches: Vec<&Patch> = batch.iter().map(|&i| &pending[i].patch).collect();
                let started = Instant::now();
                let outcome = match tagger.infer(&patches) {
                    Ok(out) if out.len() == batch.len() => Ok(out),
                    Ok(out) => Err(format!(
                        "tagger returned {} outputs for {} patches",
                        out.len(),
                        batch.len()
                    )),
                    Err(e) => Err(e.to_string()),
                };
                let ms = started.elapsed().as_secs_f64() * 1000.0;
                match outcome {
                    Ok(out) => {
                        for (&i, o) in batch.iter().zip(out) {
                            results[i] = Some(o);
                        }
                        self.infer_failures = 0;
                        self.infer_error = None;
                    }
                    Err(e) => {
                        // Counted as negative windows, not gated ones.
                        for &i in batch {
                            results[i] = Some(TagOutput::default());
                        }
                        self.infer_failures = self.infer_failures.saturating_add(1);
                        if self.infer_failures == 1 || self.infer_failures == MAX_INFER_FAILURES {
                            tracing::warn!(error = %e, failures = self.infer_failures, "audio inference failed");
                        } else {
                            tracing::debug!(error = %e, "audio inference failed");
                        }
                        self.infer_error = Some(e);
                    }
                }
                let mut seen: Vec<&str> = Vec::new();
                for &i in batch {
                    let id = &*pending[i].camera_id;
                    if !seen.contains(&id) {
                        seen.push(id);
                    }
                }
                for id in seen {
                    if let Some(c) = self.cams.iter_mut().find(|c| c.id == id) {
                        c.record_infer(ms);
                    }
                }
            }
        }
        for (p, result) in pending.into_iter().zip(results) {
            if let Some(cam) = self.cams.iter_mut().find(|c| *c.id == *p.camera_id) {
                cam.analyser.on_scores(p.seq, result, &mut self.events);
            }
        }
        let failing = |n: u32| n >= MAX_INFER_FAILURES;
        if failing(failures_before) != failing(self.infer_failures) {
            for i in 0..self.cams.len() {
                self.refresh(i);
            }
        }
    }

    /// Sends the episode events as `bark.start` / `bark.end`.
    fn emit_events(&mut self) {
        for event in self.events.drain(..) {
            let body = match event {
                EpisodeEvent::Started {
                    id,
                    camera_id,
                    start_ms,
                    kind,
                    continuation_of,
                } => DaemonMessage::BarkStart(BarkStart {
                    episode_id: id,
                    camera_id,
                    start_ms: ts(start_ms),
                    kind: bark_kind(kind),
                    continuation_of,
                }),
                EpisodeEvent::Ended(summary) => {
                    DaemonMessage::BarkEnd(bark_end(summary, &self.tagger_name, self.head_version))
                }
            };
            self.outbox.emit(body);
        }
    }

    fn publish(&self) {
        let audio = self
            .cams
            .iter()
            .map(|c| (c.id.clone(), c.health(self.state(c).0)))
            .collect::<HashMap<_, _>>();
        self.health.set_audio(audio);
    }

    fn apply_config(&mut self, update: ConfigUpdate) {
        let global = update.settings.audio;
        let keep: Vec<&str> = update
            .cameras
            .iter()
            .map(|c| c.camera_id.as_str())
            .collect();
        // Cameras no longer configured: end the episode, stop, report off, forget.
        let mut i = 0;
        while i < self.cams.len() {
            if keep.contains(&self.cams[i].id.as_str()) {
                i += 1;
                continue;
            }
            self.cams[i].enabled = false;
            self.sync(i);
            self.refresh(i);
            self.cams.remove(i);
        }
        for config in &update.cameras {
            let settings = config
                .detection
                .as_ref()
                .map_or_else(|| global.clone(), |d| d.audio.clone());
            if let Some(i) = self.cam_index(&config.camera_id) {
                self.reconfigure(i, config, settings);
            } else {
                self.cams.push(Cam::new(config, settings, &self.spec));
                let i = self.cams.len() - 1;
                self.sync(i);
                self.refresh(i);
            }
        }
    }

    fn reconfigure(&mut self, i: usize, config: &CameraConfig, settings: AudioSettings) {
        let cam = &mut self.cams[i];
        if cam.settings != settings {
            cam.analyser
                .set_params(gate_params(&settings), episode_params(&settings));
            cam.settings = settings;
        }
        let url_changed = cam.url != config.audio_input_url;
        cam.enabled = config.enabled;
        cam.paused = config.paused;
        cam.url.clone_from(&config.audio_input_url);
        if url_changed && cam.ingest.is_some() {
            // Ends the episode before the reasons below would (disabled / paused win).
            let reason = stop_reason(cam);
            self.stop_reader(i, reason);
        }
        self.sync(i);
        self.refresh(i);
    }

    fn set_paused(&mut self, camera_id: &str, paused: bool) {
        let Some(i) = self.cam_index(camera_id) else {
            tracing::debug!(camera = %camera_id, "audio pause/resume for an unknown camera");
            return;
        };
        if self.cams[i].paused == paused {
            return;
        }
        self.cams[i].paused = paused;
        self.sync(i);
        self.refresh(i);
    }

    fn ingest_event(&mut self, generation: u64, event: IngestEvent) {
        let Some(i) = self.cam_index(&event.camera_id) else {
            return;
        };
        let cam = &mut self.cams[i];
        if cam.generation != generation || cam.ingest.is_none() {
            return;
        }
        match event.state {
            IngestState::Starting => cam.feed = Feed::Starting,
            IngestState::Analysing => cam.feed = Feed::Listening,
            IngestState::StreamError => {
                let reason = event.reason.unwrap_or_else(|| "stream error".to_owned());
                tracing::warn!(camera = %event.camera_id, run = event.run, %reason, "audio stream error");
                cam.analyser.finish(EndReason::StreamLost, &mut self.events);
                cam.feed = Feed::Error(reason);
                self.emit_events();
            }
            IngestState::Stopped => {}
        }
        self.refresh(i);
    }

    fn wanted(&self, i: usize) -> bool {
        let cam = &self.cams[i];
        cam.on() && cam.url.is_some() && !cam.paused && self.tagger.is_some()
    }

    /// Starts or stops the camera's reader to match its gates.
    fn sync(&mut self, i: usize) {
        let want = self.wanted(i);
        let running = self.cams[i].ingest.is_some();
        if want && !running {
            self.start_reader(i);
        } else if !want && running {
            let reason = stop_reason(&self.cams[i]);
            self.stop_reader(i, reason);
        }
    }

    fn start_reader(&mut self, i: usize) {
        let cam = &mut self.cams[i];
        cam.generation += 1;
        let Some(url) = cam.url.as_deref() else {
            return;
        };
        let command = match (self.options.input)(url) {
            Ok(c) => c,
            Err(e) => {
                tracing::error!(camera = %cam.id, error = %e, "audio input refused");
                cam.feed = Feed::Error(e);
                return;
            }
        };
        let generation = cam.generation;
        let handle = self.handle.clone();
        let sink: EventSink = Arc::new(move |event: IngestEvent| {
            handle.send(AudioCommand::Ingest { generation, event });
        });
        let config = AudioIngestConfig {
            camera_id: cam.id.clone(),
            command,
            timing: self.options.timing,
        };
        cam.feed = Feed::Starting;
        match AudioIngest::start(config, self.chunk_tx.clone(), sink) {
            Ok(ingest) => cam.ingest = Some(ingest),
            Err(e) => {
                tracing::error!(camera = %cam.id, error = %e, "starting the audio reader failed");
                cam.feed = Feed::Error(format!("reader start failed: {e}"));
            }
        }
    }

    /// Ends the camera's episode with `reason`, stops its reader (returns once ffmpeg has
    /// exited) and drops its queued chunks and unscored patches.
    fn stop_reader(&mut self, i: usize, reason: EndReason) {
        let cam = &mut self.cams[i];
        cam.generation += 1;
        cam.analyser.finish(reason, &mut self.events);
        if let Some(ingest) = cam.ingest.take() {
            let s = ingest.stats();
            ingest.stop();
            cam.base.chunks += s.chunks;
            cam.base.dropped += s.dropped_chunks;
            cam.base.restarts += s.restarts;
            cam.base.last_chunk_ms = cam.base.last_chunk_ms.max(s.last_chunk_ms);
        }
        cam.feed = Feed::Starting;
        let id = cam.id.clone();
        self.pending.retain(|p| *p.camera_id != *id);
        while let Ok(chunk) = self.chunk_rx.try_recv() {
            if *chunk.camera_id != *id {
                self.on_chunk(&chunk);
            }
        }
        self.emit_events();
    }

    /// The camera's derived audio state and its reason.
    fn state(&self, cam: &Cam) -> (AudioState, Option<String>) {
        if !cam.on() {
            return (AudioState::Off, Some("disabled".to_owned()));
        }
        if let Some(e) = &self.tagger_error {
            return (AudioState::NoModel, Some(e.clone()));
        }
        if cam.url.is_none() {
            return (AudioState::Off, Some("no_stream".to_owned()));
        }
        if cam.paused {
            return (AudioState::Paused, Some("talk".to_owned()));
        }
        if self.infer_failures >= MAX_INFER_FAILURES {
            let e = self.infer_error.as_deref().unwrap_or("inference failing");
            return (AudioState::Error, Some(format!("inference: {e}")));
        }
        match &cam.feed {
            Feed::Starting => (AudioState::Starting, None),
            Feed::Listening => (AudioState::Listening, None),
            Feed::Error(e) => (AudioState::StreamError, Some(e.clone())),
        }
    }

    /// Recomputes the camera's state and sends `audio.state` when it changed.
    fn refresh(&mut self, i: usize) {
        let next = self.state(&self.cams[i]);
        let cam = &mut self.cams[i];
        if cam.sent.as_ref() == Some(&next) {
            return;
        }
        tracing::info!(camera = %cam.id, state = ?next.0, reason = ?next.1, "audio state");
        cam.sent = Some(next.clone());
        self.outbox
            .emit(DaemonMessage::AudioState(AudioStateChange {
                camera_id: cam.id.clone(),
                state: next.0,
                reason: next.1,
                at_ms: ts(now_ms()),
            }));
    }

    fn shutdown(&mut self) {
        for i in 0..self.cams.len() {
            self.stop_reader(i, EndReason::Shutdown);
        }
        self.pending.clear();
        self.emit_events();
        self.publish();
    }
}

/// Why a reader that must stop ends its episode.
fn stop_reason(cam: &Cam) -> EndReason {
    if !cam.on() {
        EndReason::Disabled
    } else if cam.paused {
        EndReason::Paused
    } else {
        EndReason::StreamLost
    }
}

fn ts(ms: i64) -> u64 {
    u64::try_from(ms).unwrap_or(0)
}

pub fn gate_params(settings: &AudioSettings) -> GateParams {
    GateParams {
        gate_dbfs: settings.gate_dbfs,
        ..GateParams::default()
    }
}

pub fn episode_params(settings: &AudioSettings) -> EpisodeParams {
    let t = settings.thresholds;
    EpisodeParams {
        thresholds: episode::KindThresholds {
            bark: t.bark,
            howl: t.howl,
            whine: t.whine,
            growl: t.growl,
        },
        kinds: settings.kinds.iter().copied().map(kind).collect(),
        open_windows: settings.open_windows,
        open_of: settings.open_of,
        close_quiet_ms: settings.close_quiet_ms,
        merge_gap_ms: settings.merge_gap_ms,
        max_episode_ms: settings.max_episode_ms,
    }
}

pub const fn kind(k: BarkKind) -> Kind {
    match k {
        BarkKind::Bark => Kind::Bark,
        BarkKind::Howl => Kind::Howl,
        BarkKind::Whine => Kind::Whine,
        BarkKind::Growl => Kind::Growl,
    }
}

pub const fn bark_kind(k: Kind) -> BarkKind {
    match k {
        Kind::Bark => BarkKind::Bark,
        Kind::Howl => BarkKind::Howl,
        Kind::Whine => BarkKind::Whine,
        Kind::Growl => BarkKind::Growl,
    }
}

pub const fn end_reason(r: EndReason) -> BarkEndReason {
    match r {
        EndReason::Quiet => BarkEndReason::Quiet,
        EndReason::MaxDuration => BarkEndReason::MaxDuration,
        EndReason::Paused => BarkEndReason::Paused,
        EndReason::StreamLost => BarkEndReason::StreamLost,
        EndReason::Disabled => BarkEndReason::Disabled,
        EndReason::Shutdown => BarkEndReason::Shutdown,
    }
}

const fn peaks(p: KindScores) -> KindPeaks {
    KindPeaks {
        bark: p.bark,
        howl: p.howl,
        whine: p.whine,
        growl: p.growl,
        dog: p.dog,
    }
}

/// The protocol's `bark.end` for a finished episode.
pub fn bark_end(s: EpisodeSummary, tagger: &str, head_version: Option<u32>) -> BarkEnd {
    BarkEnd {
        episode_id: s.id,
        camera_id: s.camera_id,
        start_ms: ts(s.start_ms),
        end_ms: ts(s.end_ms),
        kind: bark_kind(s.kind),
        end_reason: end_reason(s.end_reason),
        continuation_of: s.continuation_of,
        bark_count: s.bark_count,
        windows: s.windows,
        positive_windows: s.positive_windows,
        peak_score: s.peak_score,
        peak_ms: ts(s.peak_ms),
        mean_score: s.mean_score,
        confidence: s.confidence,
        peaks: peaks(s.peaks),
        peak_dbfs: s.peak_dbfs,
        clip_start_ms: ts(s.clip_start_ms),
        clip_end_ms: ts(s.clip_end_ms),
        scores: WindowScores {
            hop_ms: s.scores.hop_ms,
            first_ms: ts(s.scores.first_ms),
            bark: s.scores.bark,
            howl: s.scores.howl,
            whine: s.scores.whine,
            growl: s.scores.growl,
        },
        tagger: tagger.to_owned(),
        head_version,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ActiveEp;
    use crate::protocol::KindThresholds;
    use dd_audio::model::HeadInfo;
    use dd_vision::detector::EpActive;
    use uuid::Uuid;

    #[test]
    fn settings_become_gate_and_episode_params() {
        let s = AudioSettings {
            thresholds: KindThresholds {
                bark: 0.5,
                howl: 0.4,
                whine: 0.3,
                growl: 0.2,
            },
            kinds: vec![BarkKind::Bark, BarkKind::Growl],
            gate_dbfs: -40.0,
            open_windows: 2,
            open_of: 4,
            close_quiet_ms: 1000,
            merge_gap_ms: 2000,
            max_episode_ms: 60_000,
            ..AudioSettings::default()
        };
        let g = gate_params(&s);
        assert!((g.gate_dbfs + 40.0).abs() < f32::EPSILON);
        assert!((g.flux_k - GateParams::default().flux_k).abs() < f32::EPSILON);
        let p = episode_params(&s);
        assert_eq!(p.kinds, vec![Kind::Bark, Kind::Growl]);
        assert!((p.thresholds.growl - 0.2).abs() < f32::EPSILON);
        assert_eq!(
            (
                p.open_windows,
                p.open_of,
                p.close_quiet_ms,
                p.merge_gap_ms,
                p.max_episode_ms
            ),
            (2, 4, 1000, 2000, 60_000)
        );
        // The defaults agree on both sides.
        assert_eq!(
            episode_params(&AudioSettings::default()),
            EpisodeParams::default()
        );
    }

    #[test]
    fn kinds_and_reasons_map_one_to_one() {
        for k in Kind::ALL {
            assert_eq!(kind(bark_kind(k)), k);
            assert_eq!(
                serde_json::to_value(bark_kind(k)).unwrap(),
                serde_json::to_value(k).unwrap()
            );
        }
        for r in [
            EndReason::Quiet,
            EndReason::MaxDuration,
            EndReason::Paused,
            EndReason::StreamLost,
            EndReason::Disabled,
            EndReason::Shutdown,
        ] {
            assert_eq!(
                serde_json::to_value(end_reason(r)).unwrap(),
                serde_json::to_value(r).unwrap()
            );
        }
    }

    #[test]
    fn summary_becomes_bark_end() {
        let id = Uuid::now_v7();
        let s = EpisodeSummary {
            id,
            camera_id: "garden".into(),
            start_ms: 1_000,
            end_ms: 4_000,
            kind: Kind::Howl,
            end_reason: EndReason::Paused,
            continuation_of: None,
            bark_count: 4,
            windows: 7,
            positive_windows: 5,
            peak_score: 0.9,
            peak_ms: 2_000,
            mean_score: 0.6,
            confidence: 0.7,
            peaks: KindScores {
                bark: 0.1,
                howl: 0.9,
                whine: 0.0,
                growl: 0.0,
                dog: 0.8,
            },
            peak_dbfs: -12.0,
            clip_start_ms: -500,
            clip_end_ms: 6_000,
            scores: episode::WindowScores {
                hop_ms: 480,
                first_ms: 1_000,
                bark: vec![1, 2],
                howl: vec![200, 255],
                whine: vec![0, 0],
                growl: vec![0, 0],
            },
        };
        let e = bark_end(s, "yamnet", Some(2));
        assert_eq!(e.episode_id, id);
        assert_eq!(e.kind, BarkKind::Howl);
        assert_eq!(e.end_reason, BarkEndReason::Paused);
        assert_eq!((e.start_ms, e.end_ms, e.peak_ms), (1_000, 4_000, 2_000));
        assert_eq!(e.clip_start_ms, 0, "negative times clamp to 0");
        assert!((e.peaks.dog - 0.8).abs() < f32::EPSILON);
        assert_eq!(e.scores.howl, vec![200, 255]);
        assert_eq!(e.tagger, "yamnet");
        assert_eq!(e.head_version, Some(2));
    }

    #[test]
    fn model_info_carries_the_head() {
        let info = TaggerInfo {
            name: "yamnet".into(),
            sha256: "a".repeat(64),
            head: Some(HeadInfo {
                version: 3,
                sha256: "b".repeat(64),
            }),
            ep: EpActive::Cpu,
            ep_error: Some("CUDA: no device".into()),
        };
        let m = audio_model_info(&info);
        assert_eq!(m.ep.active, ActiveEp::Cpu);
        assert_eq!(m.ep.error.as_deref(), Some("CUDA: no device"));
        assert_eq!(m.name, "yamnet");
        assert_eq!(m.head_version, Some(3));
        assert_eq!(m.head_sha256, Some("b".repeat(64)));
    }
}
