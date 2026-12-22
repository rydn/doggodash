//! Identity embeddings, behaviour samples and poses end to end without a server: lavfi scenes of
//! coloured boxes, a `FakeDetector` finding them by colour, the fake embedder (and fake pose) on
//! the `dd-embed` thread.

use std::fmt::Write as _;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use dd_daemon::config::{EmbedderDaemonConfig, EmbedderKind, PoseKind};
use dd_daemon::embed::{EmbedMonitor, EmbedPipeline, Loaded, load_embedder};
use dd_daemon::health::HealthState;
use dd_daemon::pipeline::{InputFactory, Outbox, Pipeline, PipelineOptions};
use dd_daemon::protocol::{
    ActiveEp, AudioSettings, BehaviourSettings, CameraConfig, CameraPose, ConfigUpdate,
    CoremlState, DaemonMessage, DetectionSettings, EmbedPurpose, EmbedSettings, EmbedSource,
    EmbedState, EpStatus, Lighting, POSE_KEYPOINTS, PoseState, SpoolHealth, TrackClass,
    TrackEmbedding,
};
use dd_daemon::server::HubIn;
use dd_ingest::{HwAccel, Input, ffmpeg_command, main_canvas_command};
use dd_vision::classes::ObjectClass;
use dd_vision::embed::{
    EMBED_DIM, EmbedError, Embedder, EmbedderInfo, FakeEmbedder, FakePose, decode_vector,
};
use dd_vision::fake::FakeDetector;
use dd_vision::session::CudaOptions;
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

const MAGENTA: [u8; 3] = [255, 0, 255];
const CYAN: [u8; 3] = [0, 255, 255];
const WHITE: [u8; 3] = [255, 255, 255];
const MAIN_URL: &str = "rtsp://127.0.0.1:1/garden_main?video";

fn settings(embed: EmbedSettings, tile_fps: f32) -> DetectionSettings {
    DetectionSettings {
        classes: vec![TrackClass::Dog],
        min_score: 0.5,
        threshold: 0.7,
        min_area: 0.0004,
        max_area: 0.6,
        idle_fps: 5.0,
        active_fps: 10.0,
        tile_fps,
        crop_fps: 5.0,
        audio: AudioSettings::default(),
        embed,
        // Off unless a test samples behaviour (behaviour_samples_slow_dogs_with_poses).
        behaviour: BehaviourSettings {
            sample_hz: 0.0,
            ..BehaviourSettings::default()
        },
        spool_max_mb: 256,
        spool_max_age_days: 7,
    }
}

fn config(embed: EmbedSettings, main: bool) -> ConfigUpdate {
    config_with(settings(embed, 1.0), main)
}

fn config_with(settings: DetectionSettings, main: bool) -> ConfigUpdate {
    ConfigUpdate {
        rev: 1,
        settings,
        zones: vec![],
        cameras: vec![CameraConfig {
            camera_id: "garden".into(),
            input_url: "rtsp://127.0.0.1:1/garden_sub?video".into(),
            main_input_url: main.then(|| MAIN_URL.to_owned()),
            audio_input_url: None,
            enabled: true,
            paused: false,
            pose: CameraPose {
                moving: false,
                preset_id: None,
                pose_epoch: 0,
            },
            detection: None,
        }],
    }
}

fn health() -> HealthState {
    HealthState::new(
        EpStatus {
            active: ActiveEp::Cpu,
            coreml: CoremlState::Off,
            cuda: dd_daemon::protocol::CudaState::Off,
            error: None,
        },
        Uuid::now_v7(),
        0,
    )
}

/// A 1280x720 lawn at 10 fps with `dogs` (colour hex, size px, x expression, y) overlaid, then
/// `post` (e.g. `,format=gray`).
fn scene(dogs: &[(&str, u32, &str, u32)], post: &str) -> String {
    let mut graph = "color=c=0x306030:s=1280x720:r=10[bg0]".to_owned();
    for (i, (c, size, _, _)) in dogs.iter().enumerate() {
        let _ = write!(graph, ";color=c={c}:s={size}x{size}:r=10[d{i}]");
    }
    for (i, (_, _, x, y)) in dogs.iter().enumerate() {
        let out = if i + 1 == dogs.len() {
            "[pre]".to_owned()
        } else {
            format!("[bg{}]", i + 1)
        };
        let _ = write!(graph, ";[bg{i}][d{i}]overlay=x='{x}':y={y}:eval=frame{out}");
    }
    let _ = write!(graph, ";[pre]null{post}");
    graph
}

fn factories(graph: &str) -> (InputFactory, InputFactory) {
    let sub_graph = format!("{graph},scale=640:360");
    let main_graph = graph.to_owned();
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

struct Run {
    embeddings: Vec<TrackEmbedding>,
    monitor: Arc<EmbedMonitor>,
    health: HealthState,
}

/// Runs the scene for `secs` with `embedder`, then shuts down and returns every embedding.
fn run(
    graph: &str,
    detector: FakeDetector,
    embedder: Box<dyn Embedder>,
    embed: EmbedSettings,
    main: bool,
    crop_dir: &Path,
    secs: u64,
) -> Run {
    run_loaded(
        graph,
        detector,
        Loaded::new(embedder),
        config(embed, main),
        main,
        crop_dir,
        secs,
    )
}

/// [`run`] with a whole `Loaded` (pose included) and runtime config.
fn run_loaded(
    graph: &str,
    detector: FakeDetector,
    loaded: Loaded,
    runtime: ConfigUpdate,
    main: bool,
    crop_dir: &Path,
    secs: u64,
) -> Run {
    let (sub, main_input) = factories(graph);
    let (tx, mut rx) = mpsc::channel(8192);
    let outbox = Outbox::new(tx);
    let health = health();
    let monitor = EmbedMonitor::new(EmbedState::Ready, None);
    health.set_embed(Arc::clone(&monitor));
    let (thread, link) = EmbedPipeline::start(
        loaded,
        crop_dir.to_owned(),
        outbox.clone(),
        Arc::clone(&monitor),
    )
    .unwrap();
    let mut options = PipelineOptions::new(sub).with_embed(link);
    if main {
        options = options.with_main(main_input, true);
    }
    let pipeline = Pipeline::start(
        Ok(Box::new(detector)),
        runtime,
        options,
        outbox,
        health.clone(),
    )
    .unwrap();
    std::thread::sleep(Duration::from_secs(secs));
    pipeline.shutdown();
    thread.join();
    let mut embeddings = Vec::new();
    while let Ok(m) = rx.try_recv() {
        if let HubIn::Event(DaemonMessage::TrackEmbedding(e)) = m {
            embeddings.push(e);
        }
    }
    Run {
        embeddings,
        monitor,
        health,
    }
}

fn by_track(embeddings: &[TrackEmbedding]) -> Vec<Vec<&TrackEmbedding>> {
    let mut ids: Vec<Uuid> = embeddings.iter().map(|e| e.track_id).collect();
    ids.sort();
    ids.dedup();
    ids.iter()
        .map(|id| embeddings.iter().filter(|e| e.track_id == *id).collect())
        .collect()
}

const SPOOL: SpoolHealth = SpoolHealth {
    bytes: 0,
    oldest_ms: None,
    dropped_updates: 0,
};

#[test]
#[allow(clippy::too_many_lines)] // one scenario, read top to bottom
fn two_dogs_on_the_sub_are_embedded_on_schedule_with_crops() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let crops = dir.path().join("crops");
    // Two 160 px dogs (85 px in the 384 high sub frame): one walks, one rests.
    let graph = scene(
        &[("magenta", 160, "150+30*t", 300), ("cyan", 160, "900", 300)],
        "",
    );
    let detector = FakeDetector::color_blobs(
        &[(MAGENTA, ObjectClass::Dog), (CYAN, ObjectClass::Dog)],
        0.9,
        16,
    );
    let r = run(
        &graph,
        detector,
        Box::new(FakeEmbedder::new()),
        EmbedSettings::default(),
        false,
        &crops,
        8,
    );
    let tracks = by_track(&r.embeddings);
    assert_eq!(tracks.len(), 2, "{:?}", r.embeddings);
    for t in &tracks {
        // The burst: one every 2 s, the first at once.
        assert!((2..=5).contains(&t.len()), "{} embeddings", t.len());
        for w in t.windows(2) {
            assert!(
                w[1].ts_ms - w[0].ts_ms >= 2000,
                "{} -> {}",
                w[0].ts_ms,
                w[1].ts_ms
            );
        }
    }
    // The daemon-wide cap: at most 2 per second plus the burst of 2.
    let mut ts: Vec<u64> = r.embeddings.iter().map(|e| e.ts_ms).collect();
    ts.sort_unstable();
    for (i, &t0) in ts.iter().enumerate() {
        let in_second = ts[i..].iter().take_while(|&&t| t < t0 + 1000).count();
        assert!(in_second <= 4, "{in_second} in one second: {ts:?}");
    }
    for e in &r.embeddings {
        assert_eq!(e.source, EmbedSource::Sub);
        assert_eq!(e.lighting, Lighting::Day);
        assert_eq!(e.model, "fake");
        assert!(e.px_h >= 64, "{}", e.px_h);
        assert!((e.score - 0.9).abs() < 1e-3, "{}", e.score);
        assert_eq!(e.posture, None);
        let v = decode_vector(&e.vector).unwrap();
        assert_eq!(v.len(), EMBED_DIM);
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-3);
        let rel = e.crop_path.as_deref().expect("crop written");
        assert!(rel.starts_with("garden/") && rel.ends_with(&format!("{}.jpg", e.embedding_id)));
        let file = crops.join(rel);
        let meta = std::fs::metadata(&file).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert!(meta.len() > 500);
        let day = file.parent().unwrap();
        assert_eq!(
            std::fs::metadata(day).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
    // Different dogs embed apart; one dog's crops stay close.
    let (a, b) = (&tracks[0], &tracks[1]);
    let va = decode_vector(&a[0].vector).unwrap();
    let va2 = decode_vector(&a[1].vector).unwrap();
    let vb = decode_vector(&b[0].vector).unwrap();
    let same = dd_vision::embed::cosine(&va, &va2);
    let other = dd_vision::embed::cosine(&va, &vb);
    assert!(same > other, "same {same} other {other}");

    let h = r.health.report(SPOOL, 1).embed.expect("embed health");
    assert_eq!(h.state, EmbedState::Ready);
    assert_eq!(h.embedded, r.embeddings.len() as u64);
    assert_eq!(h.queued, 0);
    assert_eq!(h.dropped, 0);
    assert_eq!(h.crop_write_errors, 0);
    assert_eq!(h.infer_ms.len(), r.embeddings.len());
}

#[test]
fn max_per_track_caps_each_track() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let graph = scene(&[("magenta", 160, "400", 300)], "");
    let embed = EmbedSettings {
        interval_ms: 100,
        max_per_track: 3,
        max_per_second: 20.0,
        ..EmbedSettings::default()
    };
    let r = run(
        &graph,
        FakeDetector::color_blob(MAGENTA, ObjectClass::Dog, 0.9, 16),
        Box::new(FakeEmbedder::new()),
        embed,
        false,
        &dir.path().join("crops"),
        5,
    );
    let tracks = by_track(&r.embeddings);
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].len(), 3);
}

#[test]
fn main_follow_crops_are_preferred_over_the_sub() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    // A 72 px dog: too small for the sub (38 px), found by tiles and followed by crops.
    let graph = scene(&[("magenta", 72, "200+40*t", 300)], "");
    let r = run(
        &graph,
        FakeDetector::color_blob(MAGENTA, ObjectClass::Dog, 0.9, 64),
        Box::new(FakeEmbedder::new()),
        EmbedSettings::default(),
        true,
        &dir.path().join("crops"),
        10,
    );
    assert!(!r.embeddings.is_empty(), "no embeddings");
    for e in &r.embeddings {
        assert_eq!(e.source, EmbedSource::Main, "{e:?}");
        assert!(e.px_h >= 64 && e.px_h <= 80, "{}", e.px_h);
    }
}

#[test]
fn a_grey_night_scene_is_tagged_ir() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let graph = scene(&[("white", 160, "400", 300)], ",format=gray");
    let r = run(
        &graph,
        FakeDetector::color_blob(WHITE, ObjectClass::Dog, 0.9, 16),
        Box::new(FakeEmbedder::new()),
        EmbedSettings::default(),
        false,
        &dir.path().join("crops"),
        4,
    );
    assert!(!r.embeddings.is_empty(), "no embeddings");
    assert!(r.embeddings.iter().all(|e| e.lighting == Lighting::Ir));
}

/// An embedder slower than the frame rate: the queue fills and jobs are dropped.
struct Slow(FakeEmbedder);

impl Embedder for Slow {
    fn embed(&mut self, rgb: &[u8]) -> Result<Vec<f32>, EmbedError> {
        std::thread::sleep(Duration::from_millis(400));
        self.0.embed(rgb)
    }

    fn info(&self) -> EmbedderInfo {
        self.0.info()
    }
}

#[test]
fn a_full_queue_drops_and_counts() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let graph = scene(&[("magenta", 160, "400", 300)], "");
    let embed = EmbedSettings {
        interval_ms: 0,
        burst: 1000,
        max_per_track: 1000,
        max_per_second: 100.0,
        ..EmbedSettings::default()
    };
    let started = Instant::now();
    let r = run(
        &graph,
        FakeDetector::color_blob(MAGENTA, ObjectClass::Dog, 0.9, 16),
        Box::new(Slow(FakeEmbedder::new())),
        embed,
        false,
        &dir.path().join("crops"),
        5,
    );
    assert!(r.monitor.dropped() > 0, "nothing dropped");
    // Shutdown drained the queue: everything queued was embedded and sent.
    assert_eq!(r.monitor.embedded(), r.embeddings.len() as u64);
    assert!(started.elapsed() < Duration::from_secs(15));
}

#[test]
fn a_missing_or_invalid_model_reports_no_model_or_error() {
    let dir = tempfile::tempdir().unwrap();
    let config = |kind| EmbedderDaemonConfig {
        embedder: kind,
        posture_head: None,
        pose: None,
        behaviour_head: None,
        crop_dir: dir.path().join("crops"),
        ep: dd_daemon::config::EmbedEp::Cpu,
        intra_threads: None,
    };
    let sha = "0".repeat(64);
    let missing = config(EmbedderKind::Dinov2 {
        path: dir.path().join("dinov2-s.onnx"),
        sha256: sha.clone(),
    });
    let Err((state, reason)) = load_embedder(&missing, dir.path(), CudaOptions::default()) else {
        panic!("a missing model loads")
    };
    assert_eq!(state, EmbedState::NoModel);
    assert!(reason.contains("not found"), "{reason}");

    let bad_file = dir.path().join("bad.onnx");
    std::fs::write(&bad_file, b"not a model").unwrap();
    let mismatch = config(EmbedderKind::Dinov2 {
        path: bad_file,
        sha256: sha,
    });
    let Err((state, _)) = load_embedder(&mismatch, dir.path(), CudaOptions::default()) else {
        panic!("a hash mismatch loads")
    };
    assert_eq!(state, EmbedState::Error);

    let mut invalid = config(EmbedderKind::Fake);
    invalid.crop_dir = "relative".into();
    let Err((state, reason)) = load_embedder(&invalid, dir.path(), CudaOptions::default()) else {
        panic!("an invalid block loads")
    };
    assert_eq!(state, EmbedState::Error);
    assert!(reason.contains("cropDir"), "{reason}");

    let mut head = config(EmbedderKind::Fake);
    head.posture_head = Some(dd_daemon::config::ModelConfig {
        path: dir.path().join("head.json"),
        sha256: "1".repeat(64),
    });
    let loaded = load_embedder(&head, dir.path(), CudaOptions::default())
        .expect("fake loads without its head");
    assert!(loaded.head.is_none());
    assert!(loaded.head_error.is_some());
    let info = loaded.model_info();
    assert_eq!(info.name, "fake");
    // hello.embedModel.sha256 must be 64 hex digits (Node's schema): all zeros for the fake.
    assert_eq!(info.sha256, "0".repeat(64));
    assert_eq!(info.dim, 384);
    assert_eq!(info.posture_head, None);
}

#[test]
fn a_missing_or_wrong_pose_model_leaves_embeddings_on() {
    let dir = tempfile::tempdir().unwrap();
    let config = |pose| EmbedderDaemonConfig {
        embedder: EmbedderKind::Fake,
        posture_head: None,
        pose: Some(pose),
        behaviour_head: None,
        crop_dir: dir.path().join("crops"),
        ep: dd_daemon::config::EmbedEp::Cpu,
        intra_threads: None,
    };
    let missing = config(PoseKind::Rtmpose {
        path: dir.path().join("rtmpose-m-ap10k.onnx"),
        sha256: "0".repeat(64),
    });
    let loaded =
        load_embedder(&missing, dir.path(), CudaOptions::default()).expect("the embedder loads");
    assert!(loaded.pose.is_none());
    let (state, reason) = loaded.pose_status.clone().unwrap();
    assert_eq!(state, PoseState::NoModel);
    assert!(reason.unwrap().contains("not found"));
    assert_eq!(loaded.pose_model_info(), None);

    let bad_file = dir.path().join("bad.onnx");
    std::fs::write(&bad_file, b"not a model").unwrap();
    let wrong = config(PoseKind::Rtmpose {
        path: bad_file,
        sha256: "0".repeat(64),
    });
    let loaded =
        load_embedder(&wrong, dir.path(), CudaOptions::default()).expect("the embedder loads");
    assert!(loaded.pose.is_none());
    assert_eq!(
        loaded.pose_status.as_ref().unwrap().0,
        PoseState::WrongModel
    );

    // The health report says why, and the embed state stays ready.
    let monitor = EmbedMonitor::new(EmbedState::Ready, None);
    monitor.set_pose(loaded.pose_status.clone());
    let h = monitor.health();
    assert_eq!(h.state, EmbedState::Ready);
    assert_eq!(h.pose.unwrap().state, PoseState::WrongModel);

    let fake = load_embedder(&config(PoseKind::Fake), dir.path(), CudaOptions::default()).unwrap();
    assert_eq!(fake.pose_status, Some((PoseState::Ready, None)));
    let info = fake.pose_model_info().unwrap();
    assert_eq!(info.name, "fake");
    assert_eq!(info.sha256, "0".repeat(64));
    assert_eq!((info.input.width, info.input.height), (256, 256));
    // Without a pose block: no pose health at all.
    let mut none = config(PoseKind::Fake);
    none.pose = None;
    assert!(
        load_embedder(&none, dir.path(), CudaOptions::default())
            .unwrap()
            .pose_status
            .is_none()
    );
}

#[test]
#[allow(clippy::too_many_lines)] // one scenario, read top to bottom
fn behaviour_samples_slow_dogs_with_poses() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let crops = dir.path().join("crops");
    // A resting cyan dog (x 900..1060, y 300..460 of 1280 x 720) and a magenta one running to
    // and fro (peak 600 px/s, about 2.4 body lengths per second on average).
    let graph = scene(
        &[
            ("cyan", 160, "900", 300),
            ("magenta", 160, "350+300*sin(2*t)", 300),
        ],
        "",
    );
    let detector = FakeDetector::color_blobs(
        &[(MAGENTA, ObjectClass::Dog), (CYAN, ObjectClass::Dog)],
        0.9,
        16,
    );
    let mut s = settings(EmbedSettings::default(), 1.0);
    s.behaviour = BehaviourSettings {
        sample_hz: 2.0,
        max_per_second: 4.0,
        max_speed: 0.5,
    };
    let loaded = Loaded::new(Box::new(FakeEmbedder::new())).with_pose(Box::new(FakePose::new()));
    let r = run_loaded(
        &graph,
        detector,
        loaded,
        config_with(s, false),
        false,
        &crops,
        7,
    );

    let (behaviour, identity): (Vec<_>, Vec<_>) = r
        .embeddings
        .iter()
        .partition(|e| e.purpose == EmbedPurpose::Behaviour);
    assert!(
        behaviour.len() >= 5,
        "{} behaviour samples",
        behaviour.len()
    );
    for e in &behaviour {
        // Only the resting dog is slow.
        assert!(
            e.bbox[0] > 0.68,
            "a behaviour sample of the running dog: {e:?}"
        );
        assert_eq!(e.crop_path, None, "a behaviour sample has no JPEG");
        let v = decode_vector(&e.vector).unwrap();
        assert_eq!(v.len(), EMBED_DIM);
        let pose = e.pose.as_ref().expect("a pose");
        assert_eq!(pose.model, "fake");
        assert_eq!(pose.keypoints.len(), POSE_KEYPOINTS);
        for [x, y, score] in &pose.keypoints {
            // Inside the padded square around the box, normalised to the frame.
            assert!(
                (0.66..=0.87).contains(x) && (0.36..=0.70).contains(y),
                "{x} {y}"
            );
            assert!((0.0..=1.0).contains(score));
        }
    }
    // At most 2 Hz per track.
    for w in behaviour.windows(2) {
        assert!(
            w[1].ts_ms - w[0].ts_ms >= 500,
            "{} -> {}",
            w[0].ts_ms,
            w[1].ts_ms
        );
    }
    // Identity crops go on as before, for both dogs, with poses too.
    assert!(
        identity.iter().any(|e| e.bbox[0] < 0.6),
        "the running dog was not embedded"
    );
    for e in &identity {
        assert!(e.crop_path.is_some());
        assert_eq!(
            e.pose.as_ref().map(|p| p.keypoints.len()),
            Some(POSE_KEYPOINTS)
        );
    }

    let h = r.health.report(SPOOL, 1).embed.expect("embed health");
    assert_eq!(h.embedded, r.embeddings.len() as u64);
    assert_eq!((h.queued, h.behaviour_queued), (0, 0));
    let pose = h.pose.expect("pose health");
    assert_eq!(pose.state, PoseState::Ready);
    assert_eq!(pose.errors, 0);
    assert_eq!(pose.infer_ms.len(), r.embeddings.len());
}
