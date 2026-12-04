//! The camera pipeline: one ingest per analysed camera, one inference thread for all of them.
//!
//! The inference thread owns the detector (one ort session shared by every camera) and one
//! `CameraTracker` per camera. It round-robins the cameras' latest-frame mailboxes, skips frames
//! while PTZ gating says so, runs the detector, feeds every detection of the camera's classes to
//! the tracker and turns the tracker's events into protocol messages ([`Outbox`]). Between
//! frames it applies Node's commands (config, pose, pause, resume) and the ingests' state
//! changes, and publishes health counters.
//!
//! Camera state is derived, never set directly: disabled > error (no detector) > paused >
//! `ptz_moving` > the ingest's state (starting, analysing, `stream_error`). Every change is sent
//! as a spooled `camera.state`.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use dd_ingest::clock::now_ms;
use dd_ingest::{
    CameraIngest, CommandSpec, EventSink, HwAccel, IngestConfig, IngestEvent, IngestState, Input,
    Mailbox, SamplerConfig, SamplerControl, StatsSnapshot, SupervisorTiming, Wakeup,
    ffmpeg_command,
};
use dd_vision::classes::ObjectClass;
use dd_vision::detector::{Detection, Detector, Rgb24Frame};
use dd_vision::track::{self, CameraTracker, Observation, TrackEvent, TrackerConfig};
use tokio::sync::mpsc::error::TrySendError;
use uuid::Uuid;

use crate::config::{camera_zones, classes, filter_settings, sampler_config, track_class};
use crate::health::{CameraSnapshot, HealthState, INFER_WINDOW, ep_status};
use crate::protocol::{
    BestSample, CameraConfig, CameraState, CameraStateChange, ConfigUpdate, DaemonMessage,
    DetectionSettings, EndReason, Pause, Paused, Pose, Resume, Sample, TrackEnd, TrackStart,
    TrackStats, TrackUpdate, ZoneEvent, ZoneEventKind, clamp_box,
};
use crate::server::HubIn;

/// Minimum time between two `track.update` messages of one track.
pub const UPDATE_INTERVAL_MS: i64 = 1_000;
/// How often counters are published for health.
const PUBLISH_EVERY: Duration = Duration::from_secs(1);
/// Longest sleep of the inference thread without frames or commands.
const IDLE_WAIT: Duration = Duration::from_millis(250);

/// Builds the ffmpeg command of a camera.
pub type InputFactory = Arc<dyn Fn(&CameraConfig) -> Result<CommandSpec, String> + Send + Sync>;

/// The production input: the camera's loopback RTSP URL, read by `ffmpeg`.
pub fn rtsp_input(ffmpeg: std::path::PathBuf, hwaccel: HwAccel) -> InputFactory {
    Arc::new(move |cam: &CameraConfig| {
        let input = Input::rtsp(cam.input_url.clone()).map_err(|e| e.to_string())?;
        Ok(ffmpeg_command(ffmpeg.clone(), &input, hwaccel))
    })
}

#[derive(Clone)]
pub struct PipelineOptions {
    pub input: InputFactory,
    pub timing: SupervisorTiming,
    pub tracker: TrackerConfig,
}

impl PipelineOptions {
    pub fn new(input: InputFactory) -> Self {
        Self {
            input,
            timing: SupervisorTiming::default(),
            tracker: TrackerConfig::default(),
        }
    }
}

/// Where the pipeline's messages go: the hub, through a bounded channel. Track starts, ends and
/// camera states wait for room; a `track.update` is dropped (and counted) when the channel is
/// full.
#[derive(Debug, Clone)]
pub struct Outbox {
    tx: tokio::sync::mpsc::Sender<HubIn>,
    dropped_updates: Arc<AtomicU64>,
}

impl Outbox {
    pub fn new(tx: tokio::sync::mpsc::Sender<HubIn>) -> Self {
        Self {
            tx,
            dropped_updates: Arc::new(AtomicU64::new(0)),
        }
    }

    /// `track.update`s dropped because the hub was behind.
    pub fn dropped_updates(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.dropped_updates)
    }

    /// Sends from the pipeline thread (never from inside the tokio runtime).
    pub fn emit(&self, body: DaemonMessage) {
        if matches!(body, DaemonMessage::TrackUpdate(_)) {
            match self.tx.try_send(HubIn::Event(body)) {
                Ok(()) | Err(TrySendError::Closed(_)) => {}
                Err(TrySendError::Full(_)) => {
                    self.dropped_updates.fetch_add(1, Ordering::Relaxed);
                }
            }
        } else if self.tx.blocking_send(HubIn::Event(body)).is_err() {
            tracing::debug!("hub gone, message not sent");
        }
    }
}

/// What the pipeline thread is asked to do.
#[derive(Debug)]
pub enum Command {
    Config(ConfigUpdate),
    Pose(Pose),
    Pause(Pause),
    Resume(Resume),
    /// From an ingest's supervisor thread; `generation` filters out a stopped ingest's events.
    Ingest {
        generation: u64,
        event: IngestEvent,
    },
    /// End every track (`shutdown`), stop every ingest, exit.
    Shutdown,
}

/// Sends commands to the pipeline thread and wakes it.
#[derive(Debug, Clone)]
pub struct PipelineHandle {
    tx: Sender<Command>,
    wakeup: Arc<Wakeup>,
}

impl PipelineHandle {
    pub fn send(&self, command: Command) {
        if self.tx.send(command).is_err() {
            tracing::debug!("pipeline gone, command dropped");
        }
        self.wakeup.notify();
    }
}

/// The detector, or why there is none (model missing, hash mismatch, ...).
pub type DetectorSlot = Result<Box<dyn Detector>, String>;

pub struct Pipeline {
    handle: PipelineHandle,
    thread: Option<JoinHandle<()>>,
}

impl Pipeline {
    pub fn start(
        detector: DetectorSlot,
        runtime: ConfigUpdate,
        options: PipelineOptions,
        outbox: Outbox,
        health: HealthState,
    ) -> std::io::Result<Self> {
        let (tx, rx) = mpsc::channel();
        let wakeup = Wakeup::new();
        let handle = PipelineHandle {
            tx,
            wakeup: Arc::clone(&wakeup),
        };
        let worker_handle = handle.clone();
        let thread = thread::Builder::new()
            .name("dd-pipeline".into())
            .spawn(move || {
                let mut worker = Worker::new(detector, options, outbox, health, worker_handle);
                worker.run(runtime, &rx, &wakeup);
            })?;
        Ok(Self {
            handle,
            thread: Some(thread),
        })
    }

    pub fn handle(&self) -> PipelineHandle {
        self.handle.clone()
    }

    /// Ends every track with `shutdown`, stops every ffmpeg and joins the thread.
    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        if let Some(t) = self.thread.take() {
            self.handle.send(Command::Shutdown);
            if t.join().is_err() {
                tracing::error!("pipeline thread panicked");
            }
        }
    }
}

impl Drop for Pipeline {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The ingest-derived part of a camera's state.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Feed {
    Starting,
    Analysing,
    Error(String),
}

#[derive(Debug, Default)]
struct PendingUpdate {
    samples: Vec<Sample>,
    zones: Vec<ZoneEvent>,
    last_flush_ms: Option<i64>,
}

struct Cam {
    config: CameraConfig,
    settings: DetectionSettings,
    classes: Vec<ObjectClass>,
    sampler: SamplerConfig,
    mailbox: Arc<Mailbox>,
    control: Arc<SamplerControl>,
    ingest: Option<CameraIngest>,
    generation: u64,
    feed: Feed,
    tracker: CameraTracker<ObjectClass>,
    reported: Option<(CameraState, Option<String>)>,
    pending: Vec<(Uuid, PendingUpdate)>,
    /// Counters of stopped ingests (each ingest counts from zero).
    base: StatsSnapshot,
    inferred: u64,
    infer_ms: Vec<f64>,
    infer_next: usize,
}

fn pose_of(config: &CameraConfig) -> track::Pose {
    track::Pose {
        moving: config.pose.moving,
        preset_id: config.pose.preset_id,
        epoch: config.pose.pose_epoch,
    }
}

fn ts(ms: i64) -> u64 {
    u64::try_from(ms).unwrap_or(0)
}

/// P2's detection as P3's observation.
pub fn observation(d: &Detection) -> Observation<ObjectClass> {
    Observation {
        class: d.class,
        score: f64::from(d.score),
        bbox: track::BBox::new(
            d.bbox.x.into(),
            d.bbox.y.into(),
            d.bbox.w.into(),
            d.bbox.h.into(),
        ),
    }
}

#[allow(clippy::cast_possible_truncation)]
fn proto_box(bbox: track::BBox) -> [f32; 4] {
    clamp_box(bbox.to_array().map(|v| v as f32))
}

#[allow(clippy::cast_possible_truncation)]
fn proto_sample(s: &track::Sample) -> Sample {
    Sample {
        ts_ms: ts(s.ts_ms),
        bbox: proto_box(s.bbox),
        score: s.score as f32,
        stationary: s.stationary,
    }
}

const fn end_reason(r: track::EndReason) -> EndReason {
    match r {
        track::EndReason::Lost => EndReason::Lost,
        track::EndReason::PtzMove => EndReason::PtzMove,
        track::EndReason::Paused => EndReason::Paused,
        track::EndReason::StreamLost => EndReason::StreamLost,
        track::EndReason::MaxDuration => EndReason::MaxDuration,
        track::EndReason::Shutdown => EndReason::Shutdown,
        track::EndReason::Disabled => EndReason::Disabled,
    }
}

impl Cam {
    fn new(
        config: CameraConfig,
        global: &DetectionSettings,
        options: &PipelineOptions,
        wakeup: &Arc<Wakeup>,
    ) -> Self {
        let settings = config.detection.clone().unwrap_or_else(|| global.clone());
        let tracker = CameraTracker::new(
            options.tracker,
            filter_settings(&settings),
            pose_of(&config),
        );
        Self {
            classes: classes(&settings),
            sampler: sampler_config(&settings),
            settings,
            mailbox: Arc::new(Mailbox::with_wakeup(Arc::clone(wakeup))),
            control: Arc::new(SamplerControl::default()),
            ingest: None,
            generation: 0,
            feed: Feed::Starting,
            tracker,
            reported: None,
            pending: Vec::new(),
            base: StatsSnapshot::default(),
            inferred: 0,
            infer_ms: Vec::with_capacity(INFER_WINDOW),
            infer_next: 0,
            config,
        }
    }

    fn id(&self) -> &str {
        &self.config.camera_id
    }

    fn stats(&self) -> StatsSnapshot {
        let cur = self
            .ingest
            .as_ref()
            .map(CameraIngest::stats)
            .unwrap_or_default();
        StatsSnapshot {
            frames_decoded: self.base.frames_decoded + cur.frames_decoded,
            frames_forwarded: self.base.frames_forwarded + cur.frames_forwarded,
            // The mailbox outlives ingests, so its drop count is already cumulative.
            frames_dropped: self.mailbox.dropped(),
            decode_restarts: self.base.decode_restarts + cur.decode_restarts,
            last_frame_ms: cur.last_frame_ms.max(self.base.last_frame_ms),
        }
    }

    fn snapshot(&self) -> CameraSnapshot {
        let s = self.stats();
        CameraSnapshot {
            camera_id: self.config.camera_id.clone(),
            state: self
                .reported
                .as_ref()
                .map_or(CameraState::Starting, |r| r.0),
            frames_decoded: s.frames_decoded,
            frames_inferred: self.inferred,
            frames_dropped: s.frames_dropped,
            decode_restarts: s.decode_restarts,
            last_frame_ms: s.last_frame_ms.map(ts),
            infer_ms: self.infer_ms.clone(),
        }
    }

    fn record_infer(&mut self, ms: f64) {
        self.inferred += 1;
        if self.infer_ms.len() < INFER_WINDOW {
            self.infer_ms.push(ms);
        } else {
            self.infer_ms[self.infer_next] = ms;
        }
        self.infer_next = (self.infer_next + 1) % INFER_WINDOW;
    }

    /// Tracker events -> `track.start`, batched `track.update` (at most one per track per
    /// second, flushed before the end) and `track.end`.
    fn emit_events(&mut self, events: Vec<TrackEvent<ObjectClass>>, now_ts: i64, outbox: &Outbox) {
        for event in events {
            match event {
                TrackEvent::Started {
                    track_id,
                    class,
                    start_ms,
                    preset_id,
                    pose_epoch,
                    first,
                } => {
                    outbox.emit(DaemonMessage::TrackStart(TrackStart {
                        track_id,
                        camera_id: self.config.camera_id.clone(),
                        class: track_class(class),
                        start_ms: ts(start_ms),
                        preset_id,
                        pose_epoch,
                        first: proto_sample(&first),
                    }));
                    self.pending.push((track_id, PendingUpdate::default()));
                }
                TrackEvent::Sample { track_id, sample } => {
                    self.pending_for(track_id)
                        .samples
                        .push(proto_sample(&sample));
                }
                TrackEvent::ZoneEnter {
                    track_id,
                    zone_id,
                    ts_ms,
                } => {
                    self.pending_for(track_id).zones.push(ZoneEvent {
                        zone_id,
                        kind: ZoneEventKind::Enter,
                        ts_ms: ts(ts_ms),
                    });
                }
                TrackEvent::ZoneExit {
                    track_id,
                    zone_id,
                    ts_ms,
                } => {
                    self.pending_for(track_id).zones.push(ZoneEvent {
                        zone_id,
                        kind: ZoneEventKind::Exit,
                        ts_ms: ts(ts_ms),
                    });
                }
                TrackEvent::Ended {
                    track_id,
                    end_ms,
                    reason,
                    stats,
                    best,
                } => {
                    if let Some(i) = self.pending.iter().position(|(id, _)| *id == track_id) {
                        let (_, p) = self.pending.swap_remove(i);
                        if !p.samples.is_empty() || !p.zones.is_empty() {
                            outbox.emit(update(track_id, p));
                        }
                    }
                    outbox.emit(DaemonMessage::TrackEnd(track_end(
                        track_id, end_ms, reason, &stats, &best,
                    )));
                }
            }
        }
        for (track_id, p) in &mut self.pending {
            let due = p
                .last_flush_ms
                .is_none_or(|last| now_ts - last >= UPDATE_INTERVAL_MS);
            if due && (!p.samples.is_empty() || !p.zones.is_empty()) {
                let batch = PendingUpdate {
                    samples: std::mem::take(&mut p.samples),
                    zones: std::mem::take(&mut p.zones),
                    last_flush_ms: None,
                };
                p.last_flush_ms = Some(now_ts);
                outbox.emit(update(*track_id, batch));
            }
        }
    }

    fn pending_for(&mut self, track_id: Uuid) -> &mut PendingUpdate {
        let i = if let Some(i) = self.pending.iter().position(|(id, _)| *id == track_id) {
            i
        } else {
            self.pending.push((track_id, PendingUpdate::default()));
            self.pending.len() - 1
        };
        &mut self.pending[i].1
    }
}

fn update(track_id: Uuid, p: PendingUpdate) -> DaemonMessage {
    DaemonMessage::TrackUpdate(TrackUpdate {
        track_id,
        samples: p.samples,
        zones: p.zones,
    })
}

#[allow(clippy::cast_possible_truncation)]
fn track_end(
    track_id: Uuid,
    end_ms: i64,
    reason: track::EndReason,
    stats: &track::TrackStats,
    best: &track::Sample,
) -> TrackEnd {
    TrackEnd {
        track_id,
        end_ms: ts(end_ms),
        reason: end_reason(reason),
        stats: TrackStats {
            max_score: stats.max_score as f32,
            median_score: stats.median_score as f32,
            samples: stats.samples,
            stationary_ms: ts(stats.stationary_ms),
            moving_ms: ts(stats.moving_ms),
        },
        best: BestSample {
            ts_ms: ts(best.ts_ms),
            bbox: proto_box(best.bbox),
            score: best.score as f32,
        },
    }
}

struct Worker {
    cams: Vec<Cam>,
    detector: Option<Box<dyn Detector>>,
    detector_error: Option<String>,
    settings: Option<DetectionSettings>,
    options: PipelineOptions,
    outbox: Outbox,
    health: HealthState,
    handle: PipelineHandle,
    next: usize,
    detect_errors: u64,
}

#[derive(PartialEq, Eq)]
enum Flow {
    Continue,
    Stop,
}

impl Worker {
    fn new(
        detector: DetectorSlot,
        options: PipelineOptions,
        outbox: Outbox,
        health: HealthState,
        handle: PipelineHandle,
    ) -> Self {
        let (detector, detector_error) = match detector {
            Ok(d) => (Some(d), None),
            Err(e) => (None, Some(e)),
        };
        Self {
            cams: Vec::new(),
            detector,
            detector_error,
            settings: None,
            options,
            outbox,
            health,
            handle,
            next: 0,
            detect_errors: 0,
        }
    }

    fn run(&mut self, runtime: ConfigUpdate, rx: &Receiver<Command>, wakeup: &Arc<Wakeup>) {
        if let Some(d) = &self.detector {
            self.health.set_ep(ep_status(&d.info().ep));
        }
        self.apply_config(runtime);
        self.publish();
        let mut next_publish = Instant::now() + PUBLISH_EVERY;
        loop {
            let generation = wakeup.generation();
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
            let worked = self.infer_one();
            if let Some(d) = self.detector.as_mut()
                && d.poll_ep()
            {
                let ep = ep_status(&d.info().ep);
                tracing::info!(active = ?ep.active, coreml = ?ep.coreml, error = ?ep.error, "execution provider changed");
                self.health.set_ep(ep);
            }
            if Instant::now() >= next_publish {
                self.publish();
                next_publish = Instant::now() + PUBLISH_EVERY;
            }
            if !worked {
                wakeup.wait(generation, IDLE_WAIT);
            }
        }
    }

    fn publish(&self) {
        self.health
            .set_cameras(self.cams.iter().map(Cam::snapshot).collect());
    }

    fn cam_index(&self, camera_id: &str) -> Option<usize> {
        self.cams.iter().position(|c| c.id() == camera_id)
    }

    fn handle_command(&mut self, command: Command) -> Flow {
        match command {
            Command::Shutdown => return Flow::Stop,
            Command::Config(update) => self.apply_config(update),
            Command::Pose(pose) => self.apply_pose(&pose),
            Command::Pause(pause) => {
                if let Some(i) = self.cam_index(&pause.camera_id) {
                    self.set_paused(i, true);
                } else {
                    tracing::warn!(camera = %pause.camera_id, "pause for an unknown camera");
                }
                self.outbox.emit(DaemonMessage::Paused(Paused {
                    request_id: pause.request_id,
                    camera_id: pause.camera_id,
                }));
            }
            Command::Resume(resume) => {
                if let Some(i) = self.cam_index(&resume.camera_id) {
                    self.set_paused(i, false);
                }
            }
            Command::Ingest { generation, event } => self.ingest_event(generation, event),
        }
        self.publish();
        Flow::Continue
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
            IngestState::Analysing => cam.feed = Feed::Analysing,
            IngestState::StreamError => {
                let reason = event.reason.unwrap_or_else(|| "stream error".to_owned());
                tracing::warn!(camera = %event.camera_id, run = event.run, %reason, "camera stream error");
                let events = cam.tracker.end_all(track::EndReason::StreamLost);
                cam.emit_events(events, now_ms(), &self.outbox);
                cam.mailbox.clear();
                cam.feed = Feed::Error(reason);
            }
            IngestState::Stopped => {}
        }
        self.refresh(i);
    }

    fn apply_pose(&mut self, pose: &Pose) {
        let Some(i) = self.cam_index(&pose.camera_id) else {
            tracing::debug!(camera = %pose.camera_id, "pose for an unknown camera");
            return;
        };
        let cam = &mut self.cams[i];
        cam.config.pose.moving = pose.moving;
        cam.config.pose.preset_id = pose.preset_id;
        cam.config.pose.pose_epoch = pose.pose_epoch;
        let now = now_ms();
        let events = cam.tracker.set_pose(pose_of(&cam.config), now);
        cam.emit_events(events, now, &self.outbox);
        if pose.moving {
            cam.mailbox.clear();
        }
        self.refresh(i);
    }

    fn set_paused(&mut self, i: usize, paused: bool) {
        let cam = &mut self.cams[i];
        if cam.config.paused == paused {
            return;
        }
        cam.config.paused = paused;
        if paused {
            let events = cam.tracker.end_all(track::EndReason::Paused);
            cam.emit_events(events, now_ms(), &self.outbox);
        }
        self.sync_ingest(i);
        self.refresh(i);
    }

    fn apply_config(&mut self, update: ConfigUpdate) {
        tracing::info!(
            rev = update.rev,
            cameras = update.cameras.len(),
            zones = update.zones.len(),
            "config applied"
        );
        let global = update.settings;
        // Cameras no longer configured: end their tracks, stop, report disabled, forget.
        let keep: Vec<&str> = update
            .cameras
            .iter()
            .map(|c| c.camera_id.as_str())
            .collect();
        let mut i = 0;
        while i < self.cams.len() {
            if keep.contains(&self.cams[i].id()) {
                i += 1;
                continue;
            }
            self.cams[i].config.enabled = false;
            let events = self.cams[i].tracker.end_all(track::EndReason::Disabled);
            self.cams[i].emit_events(events, now_ms(), &self.outbox);
            self.sync_ingest(i);
            self.refresh(i);
            self.cams.remove(i);
        }
        let mut order = Vec::with_capacity(update.cameras.len());
        for config in update.cameras {
            let id = config.camera_id.clone();
            if let Some(i) = self.cam_index(&id) {
                self.reconfigure(i, config, &global, &update.zones);
            } else {
                let mut cam = Cam::new(config, &global, &self.options, &self.handle.wakeup);
                let events = cam.tracker.set_zones(camera_zones(&update.zones, &id));
                cam.emit_events(events, now_ms(), &self.outbox);
                self.cams.push(cam);
                let i = self.cams.len() - 1;
                self.sync_ingest(i);
                self.refresh(i);
            }
            order.push(id);
        }
        self.cams.sort_by_key(|c| {
            order
                .iter()
                .position(|id| id == c.id())
                .unwrap_or(usize::MAX)
        });
        self.settings = Some(global);
        self.next = 0;
    }

    fn reconfigure(
        &mut self,
        i: usize,
        config: CameraConfig,
        global: &DetectionSettings,
        zones: &[crate::protocol::Zone],
    ) {
        let now = now_ms();
        let outbox = self.outbox.clone();
        let cam = &mut self.cams[i];
        let settings = config.detection.clone().unwrap_or_else(|| global.clone());
        let sampler = sampler_config(&settings);
        let restart = cam.ingest.is_some()
            && (cam.config.input_url != config.input_url || cam.sampler != sampler);
        if cam.settings != settings {
            cam.tracker.set_filters(filter_settings(&settings));
            cam.classes = classes(&settings);
            cam.settings = settings;
        }
        cam.sampler = sampler;
        let events = cam
            .tracker
            .set_zones(camera_zones(zones, &config.camera_id));
        cam.emit_events(events, now, &outbox);
        if cam.config.pose != config.pose {
            let events = cam.tracker.set_pose(pose_of(&config), now);
            cam.emit_events(events, now, &outbox);
            if config.pose.moving {
                cam.mailbox.clear();
            }
        }
        if cam.config.enabled && !config.enabled {
            let events = cam.tracker.end_all(track::EndReason::Disabled);
            cam.emit_events(events, now, &outbox);
        }
        if !cam.config.paused && config.paused {
            let events = cam.tracker.end_all(track::EndReason::Paused);
            cam.emit_events(events, now, &outbox);
        }
        cam.config = config;
        if restart {
            self.stop_ingest(i);
        }
        self.sync_ingest(i);
        self.refresh(i);
    }

    /// Starts or stops the camera's ffmpeg to match enabled, paused and detector presence.
    fn sync_ingest(&mut self, i: usize) {
        let want = {
            let cam = &self.cams[i];
            cam.config.enabled && !cam.config.paused && self.detector.is_some()
        };
        let running = self.cams[i].ingest.is_some();
        if want && !running {
            self.start_ingest(i);
        } else if !want && running {
            self.stop_ingest(i);
        }
    }

    fn start_ingest(&mut self, i: usize) {
        let cam = &mut self.cams[i];
        cam.generation += 1;
        let command = match (self.options.input)(&cam.config) {
            Ok(c) => c,
            Err(e) => {
                tracing::error!(camera = %cam.config.camera_id, error = %e, "camera input refused");
                cam.feed = Feed::Error(e);
                return;
            }
        };
        let generation = cam.generation;
        let handle = self.handle.clone();
        let sink: EventSink = Arc::new(move |event: IngestEvent| {
            // Non-blocking: std mpsc is unbounded, and notify only takes a short lock.
            handle.send(Command::Ingest { generation, event });
        });
        let config = IngestConfig {
            camera_id: cam.config.camera_id.clone(),
            command,
            sampler: cam.sampler,
            timing: self.options.timing,
        };
        cam.feed = Feed::Starting;
        match CameraIngest::start(
            config,
            Arc::clone(&cam.mailbox),
            Arc::clone(&cam.control),
            sink,
        ) {
            Ok(ingest) => cam.ingest = Some(ingest),
            Err(e) => {
                tracing::error!(camera = %cam.config.camera_id, error = %e, "starting the camera ingest failed");
                cam.feed = Feed::Error(format!("ingest start failed: {e}"));
            }
        }
    }

    /// Stops the camera's ffmpeg; returns once it has exited (the pause contract).
    fn stop_ingest(&mut self, i: usize) {
        let cam = &mut self.cams[i];
        cam.generation += 1;
        if let Some(ingest) = cam.ingest.take() {
            let s = ingest.stats();
            ingest.stop();
            cam.base.frames_decoded += s.frames_decoded;
            cam.base.frames_forwarded += s.frames_forwarded;
            cam.base.decode_restarts += s.decode_restarts;
            cam.base.last_frame_ms = cam.base.last_frame_ms.max(s.last_frame_ms);
        }
        cam.mailbox.clear();
        cam.control.set_dog_active(false, now_ms());
        cam.feed = Feed::Starting;
    }

    /// Recomputes the camera's state and sends `camera.state` when it changed.
    fn refresh(&mut self, i: usize) {
        let cam = &mut self.cams[i];
        let next = if !cam.config.enabled {
            (CameraState::Disabled, None)
        } else if let Some(e) = &self.detector_error {
            (CameraState::Error, Some(e.clone()))
        } else if cam.config.paused {
            (CameraState::Paused, Some("talk".to_owned()))
        } else if cam.config.pose.moving {
            (CameraState::PtzMoving, None)
        } else {
            match &cam.feed {
                Feed::Starting => (CameraState::Starting, None),
                Feed::Analysing => (CameraState::Analysing, None),
                Feed::Error(e) => (CameraState::StreamError, Some(e.clone())),
            }
        };
        if cam.reported.as_ref() == Some(&next) {
            return;
        }
        tracing::info!(camera = %cam.config.camera_id, state = ?next.0, reason = ?next.1, "camera state");
        self.outbox
            .emit(DaemonMessage::CameraState(CameraStateChange {
                camera_id: cam.config.camera_id.clone(),
                state: next.0,
                reason: next.1.clone(),
                since_ms: ts(now_ms()),
            }));
        cam.reported = Some(next);
    }

    /// Takes one frame (round-robin over cameras) and analyses it. False when none waited.
    fn infer_one(&mut self) -> bool {
        let n = self.cams.len();
        for k in 0..n {
            let i = (self.next + k) % n;
            let Some(frame) = self.cams[i].mailbox.take() else {
                continue;
            };
            self.next = (i + 1) % n;
            let cam = &mut self.cams[i];
            if cam.ingest.is_none() {
                return true;
            }
            let now = now_ms();
            if cam.tracker.accepts_frames(frame.ts_ms)
                && let Some(detector) = self.detector.as_mut()
            {
                let started = Instant::now();
                let result = Rgb24Frame::new(frame.width, frame.height, &frame.data)
                    .and_then(|rgb| detector.detect(&rgb));
                match result {
                    Ok(detections) => {
                        cam.record_infer(started.elapsed().as_secs_f64() * 1000.0);
                        let observations: Vec<_> = detections
                            .iter()
                            .filter(|d| cam.classes.contains(&d.class))
                            .map(observation)
                            .collect();
                        let events = cam.tracker.update(frame.ts_ms, &observations);
                        cam.emit_events(events, frame.ts_ms, &self.outbox);
                    }
                    Err(e) => {
                        self.detect_errors += 1;
                        if self.detect_errors.is_power_of_two() {
                            tracing::warn!(camera = %cam.config.camera_id, error = %e, count = self.detect_errors, "detection failed");
                        }
                    }
                }
            }
            cam.control
                .set_dog_active(cam.tracker.has_confirmed(ObjectClass::Dog), now);
            return true;
        }
        false
    }

    fn shutdown(&mut self) {
        let now = now_ms();
        for i in 0..self.cams.len() {
            let events = self.cams[i].tracker.end_all(track::EndReason::Shutdown);
            self.cams[i].emit_events(events, now, &self.outbox);
            self.stop_ingest(i);
        }
        self.publish();
        tracing::info!("pipeline stopped");
    }
}
