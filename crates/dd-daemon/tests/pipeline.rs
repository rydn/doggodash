//! The pipeline alone (no server): PTZ pose handling, config-driven pause and the main stream
//! ingest's lifecycle, with lavfi sources and a `FakeDetector`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use dd_daemon::health::HealthState;
use dd_daemon::pipeline::{Command, InputFactory, Outbox, Pipeline, PipelineOptions};
use dd_daemon::protocol::{
    CameraConfig, CameraPose, CameraState, ConfigUpdate, DaemonMessage, DetectionSettings,
    EndReason, EpStatus, MainHealth, MainState, Pause, PauseReason, Pose, Resume, SpoolHealth,
    TrackClass,
};
use dd_daemon::server::HubIn;
use dd_ingest::{HwAccel, Input, ffmpeg_command, main_canvas_command};
use dd_vision::classes::ObjectClass;
use dd_vision::detector::{
    BBox, DetectError, Detection, Detector, DetectorInfo, EpActive, Rgb24Frame,
};
use dd_vision::fake::FakeDetector;
use tokio::sync::mpsc;
use uuid::Uuid;

fn ffmpeg_available() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn config(paused: bool, pose: CameraPose) -> ConfigUpdate {
    ConfigUpdate {
        rev: 1,
        settings: DetectionSettings {
            classes: vec![TrackClass::Dog],
            min_score: 0.5,
            threshold: 0.7,
            min_area: 0.0004,
            max_area: 0.6,
            idle_fps: 5.0,
            active_fps: 10.0,
            tile_fps: 1.0,
            crop_fps: 5.0,
            audio: dd_daemon::protocol::AudioSettings::default(),
            embed: dd_daemon::protocol::EmbedSettings::default(),
            behaviour: dd_daemon::protocol::BehaviourSettings::default(),
            spool_max_mb: 256,
            spool_max_age_days: 7,
        },
        zones: vec![],
        cameras: vec![CameraConfig {
            camera_id: "ptz".into(),
            input_url: "rtsp://127.0.0.1:1/ptz_sub?video".into(),
            main_input_url: None,
            audio_input_url: None,
            enabled: true,
            paused,
            pose,
            detection: None,
        }],
    }
}

/// Receives until `pred` holds; returns what was seen.
fn until(
    rx: &mut mpsc::Receiver<HubIn>,
    timeout: Duration,
    mut pred: impl FnMut(&DaemonMessage) -> bool,
) -> Vec<DaemonMessage> {
    let deadline = Instant::now() + timeout;
    let mut seen = Vec::new();
    while Instant::now() < deadline {
        match rx.try_recv() {
            Ok(HubIn::Event(m)) => {
                let hit = pred(&m);
                seen.push(m);
                if hit {
                    return seen;
                }
            }
            Ok(_) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
    panic!("timed out; seen {seen:?}");
}

fn state_is(m: &DaemonMessage, s: CameraState) -> bool {
    matches!(m, DaemonMessage::CameraState(c) if c.state == s)
}

#[test]
#[allow(clippy::too_many_lines)] // one scenario, read top to bottom
fn ptz_moves_end_tracks_gate_frames_and_stamp_the_new_preset() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let (tx, mut rx) = mpsc::channel(1024);
    let detector = FakeDetector::from_fn(|_| {
        vec![Detection::new(
            ObjectClass::Dog,
            0.95,
            BBox::new(0.3, 0.3, 0.2, 0.2),
        )]
    });
    let input = Arc::new(|_: &CameraConfig| {
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi("testsrc2=size=640x360:rate=20"),
            HwAccel::None,
        ))
    });
    let health = HealthState::new(
        EpStatus {
            active: dd_daemon::protocol::ActiveEp::Cpu,
            coreml: dd_daemon::protocol::CoremlState::Off,
            cuda: dd_daemon::protocol::CudaState::Off,
            error: None,
        },
        uuid::Uuid::now_v7(),
        0,
    );
    let pose = CameraPose {
        moving: false,
        preset_id: Some(1),
        pose_epoch: 1,
    };
    let pipeline = Pipeline::start(
        Ok(Box::new(detector)),
        config(false, pose),
        PipelineOptions::new(input),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let handle = pipeline.handle();

    let seen = until(&mut rx, Duration::from_secs(20), |m| {
        matches!(m, DaemonMessage::TrackStart(_))
    });
    let Some(DaemonMessage::TrackStart(first)) = seen.last() else {
        unreachable!()
    };
    assert_eq!(first.preset_id, Some(1));
    assert_eq!(first.pose_epoch, 1);

    handle.send(Command::Pose(Pose {
        camera_id: "ptz".into(),
        moving: true,
        preset_id: None,
        pose_epoch: 2,
    }));
    let seen = until(&mut rx, Duration::from_secs(5), |m| {
        state_is(m, CameraState::PtzMoving)
    });
    assert!(
        seen.iter().any(
            |m| matches!(m, DaemonMessage::TrackEnd(e) if e.reason == EndReason::PtzMove && e.track_id == first.track_id)
        ),
        "{seen:?}"
    );
    // While moving no track starts.
    let quiet_until = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < quiet_until {
        if let Ok(HubIn::Event(m)) = rx.try_recv() {
            assert!(
                !matches!(m, DaemonMessage::TrackStart(_)),
                "no track while moving"
            );
        }
        std::thread::sleep(Duration::from_millis(10));
    }

    handle.send(Command::Pose(Pose {
        camera_id: "ptz".into(),
        moving: false,
        preset_id: Some(3),
        pose_epoch: 3,
    }));
    let seen = until(&mut rx, Duration::from_secs(20), |m| {
        matches!(m, DaemonMessage::TrackStart(_))
    });
    assert!(seen.iter().any(|m| state_is(m, CameraState::Analysing)));
    let Some(DaemonMessage::TrackStart(second)) = seen.last() else {
        unreachable!()
    };
    assert_ne!(second.track_id, first.track_id);
    assert_eq!(second.preset_id, Some(3));
    assert_eq!(second.pose_epoch, 3);

    // A config with paused: true pauses without a pause message (no `paused` reply).
    handle.send(Command::Config(config(
        true,
        CameraPose {
            moving: false,
            preset_id: Some(3),
            pose_epoch: 3,
        },
    )));
    let seen = until(&mut rx, Duration::from_secs(5), |m| {
        state_is(m, CameraState::Paused)
    });
    assert!(
        seen.iter()
            .any(|m| matches!(m, DaemonMessage::TrackEnd(e) if e.reason == EndReason::Paused))
    );
    assert!(!seen.iter().any(|m| matches!(m, DaemonMessage::Paused(_))));
    assert_eq!(health.camera_states()[0].state, CameraState::Paused);

    pipeline.shutdown();
    // Nothing was open at shutdown, so no shutdown end; the channel drains cleanly.
    while let Ok(m) = rx.try_recv() {
        if let HubIn::Event(DaemonMessage::TrackEnd(e)) = m {
            assert_ne!(e.reason, EndReason::Shutdown);
        }
    }
}

/// At every start Node learns the camera's preset from the PTZ pose log a few seconds after the
/// daemon got its config (preset unknown) and reports it as a stationary pose. That is not a
/// move: the running track goes on, no `ptz_moving` state (task #109).
#[test]
fn a_learnt_startup_preset_does_not_end_tracks() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let (tx, mut rx) = mpsc::channel(1024);
    let detector = FakeDetector::from_fn(|_| {
        vec![Detection::new(
            ObjectClass::Dog,
            0.95,
            BBox::new(0.3, 0.3, 0.2, 0.2),
        )]
    });
    let input = Arc::new(|_: &CameraConfig| {
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi("testsrc2=size=640x360:rate=20"),
            HwAccel::None,
        ))
    });
    let health = HealthState::new(
        EpStatus {
            active: dd_daemon::protocol::ActiveEp::Cpu,
            coreml: dd_daemon::protocol::CoremlState::Off,
            cuda: dd_daemon::protocol::CudaState::Off,
            error: None,
        },
        uuid::Uuid::now_v7(),
        0,
    );
    let unknown = CameraPose {
        moving: false,
        preset_id: None,
        pose_epoch: 0,
    };
    let pipeline = Pipeline::start(
        Ok(Box::new(detector)),
        config(false, unknown),
        PipelineOptions::new(input),
        Outbox::new(tx),
        health,
    )
    .unwrap();
    let handle = pipeline.handle();
    until(&mut rx, Duration::from_secs(20), |m| {
        matches!(m, DaemonMessage::TrackStart(_))
    });

    handle.send(Command::Pose(Pose {
        camera_id: "ptz".into(),
        moving: false,
        preset_id: Some(4),
        pose_epoch: 1,
    }));
    let quiet_until = Instant::now() + Duration::from_millis(2000);
    while Instant::now() < quiet_until {
        if let Ok(HubIn::Event(m)) = rx.try_recv() {
            assert!(
                !matches!(m, DaemonMessage::TrackEnd(_) | DaemonMessage::TrackStart(_)),
                "the track goes on: {m:?}"
            );
            assert!(!state_is(&m, CameraState::PtzMoving), "{m:?}");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    pipeline.shutdown();
}

const SUB_URL: &str = "rtsp://127.0.0.1:1/garden_sub?video";
const MAIN_URL: &str = "rtsp://127.0.0.1:1/garden_main?video";
/// The main factory maps this URL to an input ffmpeg cannot open.
const BROKEN_URL: &str = "rtsp://127.0.0.1:1/broken_main?video";

fn main_config(rev: u64, main_url: Option<&str>, tile_fps: f32) -> ConfigUpdate {
    let mut c = config(
        false,
        CameraPose {
            moving: false,
            preset_id: None,
            pose_epoch: 0,
        },
    );
    c.rev = rev;
    c.settings.tile_fps = tile_fps;
    let cam = &mut c.cameras[0];
    cam.camera_id = "garden".into();
    cam.input_url = SUB_URL.into();
    cam.main_input_url = main_url.map(str::to_owned);
    c
}

/// Counts calls; the sub is a 640x360 lavfi source, the main a 1280x720 one (or a broken input).
fn factories() -> (
    InputFactory,
    InputFactory,
    Arc<AtomicUsize>,
    Arc<AtomicUsize>,
) {
    let sub_calls = Arc::new(AtomicUsize::new(0));
    let main_calls = Arc::new(AtomicUsize::new(0));
    let sc = Arc::clone(&sub_calls);
    let sub: InputFactory = Arc::new(move |_: &CameraConfig| {
        sc.fetch_add(1, Ordering::SeqCst);
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi("testsrc2=size=640x360:rate=20"),
            HwAccel::None,
        ))
    });
    let mc = Arc::clone(&main_calls);
    let main: InputFactory = Arc::new(move |cam: &CameraConfig| {
        mc.fetch_add(1, Ordering::SeqCst);
        let graph = if cam.main_input_url.as_deref() == Some(BROKEN_URL) {
            "no_such_lavfi_source"
        } else {
            "testsrc2=size=1280x720:rate=10"
        };
        Ok(main_canvas_command(
            "ffmpeg",
            &Input::lavfi(graph),
            HwAccel::None,
        ))
    });
    (sub, main, sub_calls, main_calls)
}

fn cpu_health() -> HealthState {
    HealthState::new(
        EpStatus {
            active: dd_daemon::protocol::ActiveEp::Cpu,
            coreml: dd_daemon::protocol::CoremlState::Off,
            cuda: dd_daemon::protocol::CudaState::Off,
            error: None,
        },
        Uuid::now_v7(),
        0,
    )
}

const SPOOL: SpoolHealth = SpoolHealth {
    bytes: 0,
    oldest_ms: None,
    dropped_updates: 0,
};

/// The camera's `health.main` and state once `pred` holds.
fn wait_main(
    health: &HealthState,
    timeout: Duration,
    mut pred: impl FnMut(&MainHealth, CameraState) -> bool,
) -> (MainHealth, CameraState) {
    let deadline = Instant::now() + timeout;
    let mut last = None;
    while Instant::now() < deadline {
        let report = health.report(SPOOL, dd_ingest::clock::now_ms().try_into().unwrap());
        if let Some(cam) = report.cameras.first()
            && let Some(main) = &cam.main
        {
            if pred(main, cam.state) {
                return (main.clone(), cam.state);
            }
            last = Some((main.clone(), cam.state));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("timed out; last {last:?}");
}

/// A fake detector that reports `CoreML` as its active execution provider.
struct CoremlFake(FakeDetector);

/// A fake detector that reports CUDA as its active execution provider.
struct CudaFake(FakeDetector);

impl Detector for CudaFake {
    fn input_size(&self) -> (u32, u32) {
        self.0.input_size()
    }

    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError> {
        self.0.detect(frame)
    }

    fn info(&self) -> DetectorInfo {
        let mut info = self.0.info();
        info.ep.active = EpActive::Cuda;
        info
    }
}

impl Detector for CoremlFake {
    fn input_size(&self) -> (u32, u32) {
        self.0.input_size()
    }

    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError> {
        self.0.detect(frame)
    }

    fn info(&self) -> DetectorInfo {
        let mut info = self.0.info();
        info.ep.active = EpActive::Coreml;
        info
    }
}

fn no_camera_state(rx: &mut mpsc::Receiver<HubIn>, for_: Duration) {
    let deadline = Instant::now() + for_;
    while Instant::now() < deadline {
        if let Ok(HubIn::Event(m)) = rx.try_recv() {
            assert!(
                !matches!(m, DaemonMessage::CameraState(_)),
                "the camera state must not change: {m:?}"
            );
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
#[allow(clippy::too_many_lines)] // one scenario, read top to bottom
fn main_ingest_follows_its_gates_pause_and_url() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let (tx, mut rx) = mpsc::channel(1024);
    let (sub, main, sub_calls, main_calls) = factories();
    let health = cpu_health();
    let pipeline = Pipeline::start(
        Ok(Box::new(FakeDetector::empty())),
        main_config(1, None, 1.0),
        PipelineOptions::new(sub).with_main(main, true),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let handle = pipeline.handle();
    let t = Duration::from_secs(20);

    // No mainInputUrl: gated, never started.
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    let (m, _) = wait_main(&health, t, |m, _| m.state == MainState::Gated);
    assert_eq!(m.reason, None);
    assert_eq!(main_calls.load(Ordering::SeqCst), 0);

    // A URL starts it; frames arrive; the camera state does not move.
    handle.send(Command::Config(main_config(2, Some(MAIN_URL), 1.0)));
    wait_main(&health, t, |m, _| {
        m.state == MainState::Analysing && m.fps_in > 0.0
    });
    assert_eq!(main_calls.load(Ordering::SeqCst), 1);
    assert_eq!(sub_calls.load(Ordering::SeqCst), 1);

    // A URL change restarts only the main ingest.
    handle.send(Command::Config(main_config(
        3,
        Some("rtsp://127.0.0.1:1/garden_main?video&x=1"),
        1.0,
    )));
    wait_main(&health, t, |_, _| main_calls.load(Ordering::SeqCst) == 2);
    no_camera_state(&mut rx, Duration::from_millis(500));
    wait_main(&health, t, |m, s| {
        m.state == MainState::Analysing && s == CameraState::Analysing
    });
    assert_eq!(sub_calls.load(Ordering::SeqCst), 1, "the sub kept running");

    // tileFps 0 turns it off.
    handle.send(Command::Config(main_config(4, Some(MAIN_URL), 0.0)));
    let (m, _) = wait_main(&health, t, |m, _| m.state == MainState::Off);
    assert_eq!(m.reason.as_deref(), Some("tileFps 0"));
    handle.send(Command::Config(main_config(5, Some(MAIN_URL), 1.0)));
    wait_main(&health, t, |m, _| m.state == MainState::Analysing);
    let calls = main_calls.load(Ordering::SeqCst);
    assert_eq!(calls, 3, "one start per URL change or turn-on");

    // PTZ moving keeps the main ffmpeg running (the tracker gate drops its frames).
    handle.send(Command::Pose(Pose {
        camera_id: "garden".into(),
        moving: true,
        preset_id: None,
        pose_epoch: 1,
    }));
    until(&mut rx, t, |m| state_is(m, CameraState::PtzMoving));
    let (m, _) = wait_main(&health, t, |_, s| s == CameraState::PtzMoving);
    assert_eq!(m.state, MainState::Analysing);
    handle.send(Command::Pose(Pose {
        camera_id: "garden".into(),
        moving: false,
        preset_id: None,
        pose_epoch: 2,
    }));
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    assert_eq!(main_calls.load(Ordering::SeqCst), calls);

    // Pause stops both ingests before `paused`.
    let request_id = "pause-1".to_owned();
    handle.send(Command::Pause(Pause {
        request_id: request_id.clone(),
        camera_id: "garden".into(),
        reason: PauseReason::Talk,
    }));
    until(
        &mut rx,
        t,
        |m| matches!(m, DaemonMessage::Paused(p) if p.request_id == request_id),
    );
    let report = health.report(SPOOL, dd_ingest::clock::now_ms().try_into().unwrap());
    let cam = &report.cameras[0];
    assert_eq!(cam.state, CameraState::Paused);
    let m = cam.main.as_ref().unwrap();
    assert_eq!(
        (m.state, m.reason.as_deref()),
        (MainState::Off, Some("paused"))
    );
    std::thread::sleep(Duration::from_millis(1200));
    let report = health.report(SPOOL, dd_ingest::clock::now_ms().try_into().unwrap());
    let cam = &report.cameras[0];
    assert!(cam.fps_in.abs() < f64::EPSILON, "sub stopped: {cam:?}");
    assert!(
        cam.main.as_ref().unwrap().fps_in.abs() < f64::EPSILON,
        "main stopped: {cam:?}"
    );

    handle.send(Command::Resume(Resume {
        camera_id: "garden".into(),
    }));
    wait_main(&health, t, |m, s| {
        m.state == MainState::Analysing && s == CameraState::Analysing
    });
    assert_eq!(sub_calls.load(Ordering::SeqCst), 2);
    assert_eq!(main_calls.load(Ordering::SeqCst), calls + 1);
    while rx.try_recv().is_ok() {}

    // A main stream error shows only in health.main.
    handle.send(Command::Config(main_config(6, Some(BROKEN_URL), 1.0)));
    let (m, s) = wait_main(&health, t, |m, _| m.state == MainState::StreamError);
    assert!(m.reason.is_some());
    assert_eq!(s, CameraState::Analysing);
    no_camera_state(&mut rx, Duration::from_millis(500));

    // Node gating it off again.
    handle.send(Command::Config(main_config(7, None, 1.0)));
    wait_main(&health, t, |m, _| m.state == MainState::Gated);

    pipeline.shutdown();
}

#[test]
fn main_ingest_waits_for_an_accelerated_ep_unless_overridden() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let t = Duration::from_secs(20);

    // CPU execution provider without the override: cpu_ep, never started.
    let (tx, mut rx) = mpsc::channel(1024);
    let (sub, main, _, main_calls) = factories();
    let health = cpu_health();
    let pipeline = Pipeline::start(
        Ok(Box::new(FakeDetector::empty())),
        main_config(1, Some(MAIN_URL), 1.0),
        PipelineOptions::new(sub).with_main(main, false),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    wait_main(&health, t, |m, _| m.state == MainState::CpuEp);
    assert_eq!(main_calls.load(Ordering::SeqCst), 0);
    pipeline.shutdown();

    // CoreML active: it starts.
    let (tx, mut rx) = mpsc::channel(1024);
    let (sub, main, _, main_calls) = factories();
    let health = cpu_health();
    let pipeline = Pipeline::start(
        Ok(Box::new(CoremlFake(FakeDetector::empty()))),
        main_config(1, Some(MAIN_URL), 1.0),
        PipelineOptions::new(sub).with_main(main, false),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    wait_main(&health, t, |m, _| m.state == MainState::Analysing);
    assert_eq!(main_calls.load(Ordering::SeqCst), 1);
    pipeline.shutdown();

    // CUDA active: it starts too.
    let (tx, mut rx) = mpsc::channel(1024);
    let (sub, main, _, main_calls) = factories();
    let health = cpu_health();
    let pipeline = Pipeline::start(
        Ok(Box::new(CudaFake(FakeDetector::empty()))),
        main_config(1, Some(MAIN_URL), 1.0),
        PipelineOptions::new(sub).with_main(main, false),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    wait_main(&health, t, |m, _| m.state == MainState::Analysing);
    assert_eq!(main_calls.load(Ordering::SeqCst), 1);

    // No main input factory at all keeps it off.
    pipeline.shutdown();
    let (tx, _rx) = mpsc::channel(1024);
    let (sub, _, _, _) = factories();
    let health = cpu_health();
    let pipeline = Pipeline::start(
        Ok(Box::new(CoremlFake(FakeDetector::empty()))),
        main_config(1, Some(MAIN_URL), 1.0),
        PipelineOptions::new(sub),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let (m, _) = wait_main(&health, t, |m, _| m.state == MainState::Off);
    assert_eq!(m.reason.as_deref(), Some("no main input"));
    pipeline.shutdown();
}

// ---- Phase 2b: tile passes, follow crops and the governor -------------------------------------

const MAGENTA: [u8; 3] = [255, 0, 255];
/// The fake's size cliff: a blob under 64 px in the 384x384 input is missed, like RF-DETR N
/// under about 16% of the frame height.
const MIN_PX_H: u32 = 64;
/// The dog: 72x72 on the 1280x720 main (10% of the height, 38 px in the sub's 384x384 input).
const DOG_PX: u32 = 72;
const DOG_Y: u32 = 300;

/// A green lawn with the dog drawn at `x` (an ffmpeg expression of the time `t`), at 10 fps.
fn scene(x: &str) -> String {
    format!(
        "color=c=0x306030:s=1280x720:r=10[bg];color=c=magenta:s={DOG_PX}x{DOG_PX}:r=10[dog];\
         [bg][dog]overlay=x='{x}':y={DOG_Y}:eval=frame"
    )
}

/// The sub (the scene scaled to 640x360) and the main (the scene at 1280x720) of one camera.
fn scene_factories(x: &str) -> (InputFactory, InputFactory) {
    let sub_graph = format!("{},scale=640:360", scene(x));
    let main_graph = scene(x);
    let sub: InputFactory = Arc::new(move |_: &CameraConfig| {
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi(sub_graph.clone()),
            HwAccel::None,
        ))
    });
    let main: InputFactory = Arc::new(move |_: &CameraConfig| {
        Ok(main_canvas_command(
            "ffmpeg",
            &Input::lavfi(main_graph.clone()),
            HwAccel::None,
        ))
    });
    (sub, main)
}

fn dog_detector() -> FakeDetector {
    FakeDetector::color_blob(MAGENTA, ObjectClass::Dog, 0.9, MIN_PX_H)
}

fn no_track_start(rx: &mut mpsc::Receiver<HubIn>, for_: Duration) {
    let deadline = Instant::now() + for_;
    while Instant::now() < deadline {
        if let Ok(HubIn::Event(m)) = rx.try_recv() {
            assert!(
                !matches!(m, DaemonMessage::TrackStart(_)),
                "no track may start: {m:?}"
            );
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn near(a: f32, b: f32) -> bool {
    (a - b).abs() <= 0.02
}

#[allow(clippy::cast_precision_loss)]
fn px(v: u32, of: u32) -> f32 {
    v as f32 / of as f32
}

#[test]
#[allow(clippy::too_many_lines, clippy::cast_precision_loss)] // one scenario, read top to bottom
fn a_small_dog_is_found_by_tiles_and_followed_by_crops() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    // Walks right at 40 px/s for 8 s, rests 5 s at x 520, then leaves.
    let (sub, main) = scene_factories("if(lt(t,8),200+40*t,if(lt(t,13),520,-500))");
    let (tx, mut rx) = mpsc::channel(4096);
    let health = cpu_health();
    let pipeline = Pipeline::start(
        Ok(Box::new(dog_detector())),
        main_config(1, None, 1.0),
        PipelineOptions::new(sub).with_main(main, true),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let handle = pipeline.handle();
    let t = Duration::from_secs(20);

    // Main gated: the sub alone never sees a dog this small.
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    wait_main(&health, t, |m, _| m.state == MainState::Gated);
    no_track_start(&mut rx, Duration::from_secs(3));

    // Main on: tiles find it, crops confirm it once it moved.
    handle.send(Command::Config(main_config(2, Some(MAIN_URL), 1.0)));
    let seen = until(&mut rx, t, |m| matches!(m, DaemonMessage::TrackStart(_)));
    let Some(DaemonMessage::TrackStart(start)) = seen.last() else {
        unreachable!()
    };
    assert_eq!(start.class, TrackClass::Dog);
    let [left, top, width, height] = start.first.bbox;
    assert!(near(top, px(DOG_Y, 720)), "{:?}", start.first);
    assert!(near(width, px(DOG_PX, 1280)), "{:?}", start.first);
    assert!(near(height, px(DOG_PX, 720)), "{:?}", start.first);
    assert!(
        (px(200, 1280) - 0.02..=px(520, 1280) + 0.02).contains(&left),
        "{:?}",
        start.first
    );
    wait_main(&health, Duration::from_secs(5), |m, _| m.crops_per_s > 0.0);

    // It rests, then leaves: lost.
    let seen = until(
        &mut rx,
        Duration::from_secs(40),
        |m| matches!(m, DaemonMessage::TrackEnd(e) if e.track_id == start.track_id),
    );
    let Some(DaemonMessage::TrackEnd(end)) = seen.last() else {
        unreachable!()
    };
    assert_eq!(end.reason, EndReason::Lost);
    assert!(
        seen.iter()
            .all(|m| !matches!(m, DaemonMessage::TrackStart(s) if s.class == TrackClass::Dog)),
        "one dog track: {seen:?}"
    );
    let samples: Vec<_> = seen
        .iter()
        .filter_map(|m| match m {
            DaemonMessage::TrackUpdate(u) if u.track_id == start.track_id => Some(&u.samples),
            _ => None,
        })
        .flatten()
        .collect();
    let rest = [
        px(520, 1280),
        px(DOG_Y, 720),
        px(DOG_PX, 1280),
        px(DOG_PX, 720),
    ];
    assert!(
        samples
            .iter()
            .any(|s| s.bbox.iter().zip(rest).all(|(&a, b)| near(a, b))),
        "a sample at rest: {samples:?}"
    );
    let hits = end.stats.hits;
    assert_eq!(hits.sub, 0, "{hits:?}");
    assert!(hits.tile > 0, "{hits:?}");
    let seen_s = (end.end_ms - start.start_ms) as f64 / 1000.0;
    let crop_rate = f64::from(hits.crop) / seen_s;
    assert!(
        (3.0..=6.5).contains(&crop_rate),
        "crops {crop_rate:.1}/s over {seen_s:.1} s: {hits:?}"
    );

    pipeline.shutdown();
}

#[test]
fn a_static_small_box_is_masked_not_reported() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let (sub, main) = scene_factories("900");
    let (tx, mut rx) = mpsc::channel(4096);
    let health = cpu_health();
    let mut options = PipelineOptions::new(sub).with_main(main, true);
    options.tracker.lifecycle.static_hold_ms = 3_000;
    let pipeline = Pipeline::start(
        Ok(Box::new(dog_detector())),
        main_config(1, Some(MAIN_URL), 1.0),
        options,
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let t = Duration::from_secs(20);
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    let (m, _) = wait_main(&health, t, |m, _| m.static_masked > 0);
    assert_eq!(m.static_masked, 1);
    // Masked: later tiles there are discarded, so nothing starts.
    no_track_start(&mut rx, Duration::from_secs(4));
    let (m, _) = wait_main(&health, t, |_, _| true);
    assert_eq!(m.static_masked, 1);
    pipeline.shutdown();
}

/// A detector that takes `delay` per frame: keeps the pipeline thread busy.
struct SlowDetector {
    inner: FakeDetector,
    delay: Duration,
}

impl Detector for SlowDetector {
    fn input_size(&self) -> (u32, u32) {
        self.inner.input_size()
    }

    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError> {
        std::thread::sleep(self.delay);
        self.inner.detect(frame)
    }

    fn info(&self) -> DetectorInfo {
        self.inner.info()
    }
}

#[test]
fn a_busy_thread_skips_tile_passes_and_keeps_the_sub_rate() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let (sub, main, _, _) = factories();
    let (tx, mut rx) = mpsc::channel(4096);
    let health = cpu_health();
    // 250 ms per frame against 10 sub frames/s: the sub stream alone saturates the thread
    // (busy over 0.9), and it can take 4 frames/s.
    let detector = SlowDetector {
        inner: FakeDetector::empty(),
        delay: Duration::from_millis(250),
    };
    let mut config = main_config(1, Some(MAIN_URL), 1.0);
    config.settings.idle_fps = 10.0;
    let pipeline = Pipeline::start(
        Ok(Box::new(detector)),
        config,
        PipelineOptions::new(sub).with_main(main, true),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let t = Duration::from_secs(20);
    until(&mut rx, t, |m| state_is(m, CameraState::Analysing));
    let (before, _) = wait_main(&health, t, |m, _| m.tile_passes_skipped > 0);

    // Every tile pass is skipped, so all the time goes to the sub stream. Health counters are
    // published once a second, so the window is long enough to make that lag small.
    std::thread::sleep(Duration::from_secs(6));
    let report = health.report(SPOOL, dd_ingest::clock::now_ms().try_into().unwrap());
    let cam = &report.cameras[0];
    let main = cam.main.as_ref().unwrap();
    assert!(
        main.tile_passes_skipped >= before.tile_passes_skipped + 4,
        "{before:?} -> {main:?}"
    );
    assert!(
        main.tile_passes_per_s.abs() < f64::EPSILON && main.infer_per_s.abs() < f64::EPSILON,
        "{main:?}"
    );
    // Not an absolute rate: a shared CI Mac ran the fake detector below 3 fps. The point is that
    // the sub stream keeps being inferred while every tile pass is skipped.
    assert!(cam.fps_inferred >= 1.0, "the sub keeps the thread: {cam:?}");
    pipeline.shutdown();
}

const SLOW_WALK: &str = "150+10*t";

/// The blob of [`dog_detector`] reported as RF-DETR N reports a small distant dog: cat over
/// dog on the same box.
struct CatOverDog(FakeDetector);

impl Detector for CatOverDog {
    fn input_size(&self) -> (u32, u32) {
        self.0.input_size()
    }

    fn detect(&mut self, frame: &Rgb24Frame<'_>) -> Result<Vec<Detection>, DetectError> {
        Ok(self
            .0
            .detect(frame)?
            .into_iter()
            .flat_map(|d| {
                [
                    Detection::new(ObjectClass::Cat, 0.85, d.bbox),
                    Detection::new(ObjectClass::Dog, 0.75, d.bbox),
                ]
            })
            .collect())
    }

    fn info(&self) -> DetectorInfo {
        self.0.info()
    }
}

#[test]
fn a_small_dog_voted_cat_is_still_followed_by_crops() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    // Walks right slowly, kept left of the tile seams (x 150..350 of 1280 over 20 s), where the
    // merge of cut pieces would let either class through.
    let (sub, main) = scene_factories(SLOW_WALK);
    let (tx, mut rx) = mpsc::channel(4096);
    let health = cpu_health();
    let mut config = main_config(1, Some(MAIN_URL), 1.0);
    config.settings.classes = vec![TrackClass::Dog, TrackClass::Cat];
    let pipeline = Pipeline::start(
        Ok(Box::new(CatOverDog(dog_detector()))),
        config,
        PipelineOptions::new(sub).with_main(main, true),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let t = Duration::from_secs(20);
    // Every source boxes the animal as both: the tracker's dog/cat NMS keeps the cat box
    // (the higher score) and the dog one only votes, so the track is deterministically a cat
    // and must be cropped as one.
    let seen = until(&mut rx, t, |m| matches!(m, DaemonMessage::TrackStart(_)));
    let Some(DaemonMessage::TrackStart(start)) = seen.last() else {
        panic!("no track started: {seen:?}")
    };
    assert_eq!(start.class, TrackClass::Cat);
    // Cropped, and at more than the tile rate (1/s): the main sampler went active.
    wait_main(&health, t, |m, _| m.crops_per_s >= 2.0);
    pipeline.shutdown();
}

#[test]
fn a_dog_under_a_disabled_cat_box_is_still_found_by_tiles() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    // Walks right slowly, kept left of the tile seams (x 150..350 of 1280 over 20 s), where the
    // merge of cut pieces would let either class through.
    let (sub, main) = scene_factories(SLOW_WALK);
    let (tx, mut rx) = mpsc::channel(4096);
    let health = cpu_health();
    // Dog only (main_config's classes): the cat box must not suppress the dog in the merge.
    let pipeline = Pipeline::start(
        Ok(Box::new(CatOverDog(dog_detector()))),
        main_config(1, Some(MAIN_URL), 1.0),
        PipelineOptions::new(sub).with_main(main, true),
        Outbox::new(tx),
        health.clone(),
    )
    .unwrap();
    let seen = until(&mut rx, Duration::from_secs(20), |m| {
        matches!(m, DaemonMessage::TrackStart(_))
    });
    let Some(DaemonMessage::TrackStart(start)) = seen.last() else {
        panic!("no track started: {seen:?}")
    };
    assert_eq!(start.class, TrackClass::Dog);
    pipeline.shutdown();
}

/// Runs `source` on the PTZ camera with a detector that sees nothing, waits `analyse`, then
/// reports a PTZ move (which flushes the open motion bucket); returns what was sent.
fn motion_run(source: &str, analyse: Duration) -> Vec<DaemonMessage> {
    let (tx, mut rx) = mpsc::channel(1024);
    let source = source.to_owned();
    let input: InputFactory = Arc::new(move |_: &CameraConfig| {
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi(&source),
            HwAccel::None,
        ))
    });
    let pose = CameraPose {
        moving: false,
        preset_id: Some(1),
        pose_epoch: 1,
    };
    let pipeline = Pipeline::start(
        Ok(Box::new(FakeDetector::from_fn(|_| Vec::new()))),
        config(false, pose),
        PipelineOptions::new(input),
        Outbox::new(tx),
        cpu_health(),
    )
    .unwrap();
    let handle = pipeline.handle();
    let mut seen = until(&mut rx, Duration::from_secs(20), |m| {
        state_is(m, CameraState::Analysing)
    });
    std::thread::sleep(analyse);
    handle.send(Command::Pose(Pose {
        camera_id: "ptz".into(),
        moving: true,
        preset_id: None,
        pose_epoch: 2,
    }));
    seen.extend(until(&mut rx, Duration::from_secs(5), |m| {
        state_is(m, CameraState::PtzMoving)
    }));
    pipeline.shutdown();
    while let Ok(m) = rx.try_recv() {
        if let HubIn::Event(m) = m {
            seen.push(m);
        }
    }
    seen
}

fn motions(seen: &[DaemonMessage]) -> Vec<&dd_daemon::protocol::Motion> {
    seen.iter()
        .filter_map(|m| match m {
            DaemonMessage::Motion(m) => Some(m),
            _ => None,
        })
        .collect()
}

#[test]
fn moving_scenes_send_motion_buckets_and_still_scenes_none() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    // testsrc2 moves every frame; the PTZ move flushes the open bucket at once.
    let seen = motion_run("testsrc2=size=640x360:rate=20", Duration::from_millis(2500));
    let moving = motions(&seen);
    assert!(!moving.is_empty(), "{seen:?}");
    for m in &moving {
        assert_eq!(m.camera_id, "ptz");
        assert_eq!(m.start_ms % 10_000, 0);
        assert_eq!(m.end_ms, m.start_ms + 10_000);
        assert!(m.active_ms > 0 && u64::from(m.active_ms) <= m.end_ms - m.start_ms);
        assert!(m.peak > 0.005 && m.peak <= 1.0, "{m:?}");
    }
    // A flat grey scene never has motion.
    let seen = motion_run(
        "color=c=gray:size=640x360:rate=20",
        Duration::from_millis(2500),
    );
    assert!(motions(&seen).is_empty(), "{seen:?}");
}
