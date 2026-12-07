//! End-to-end tests of the daemon in-process: the real server, hub, spool and pipeline, a
//! `FakeDetector` instead of RF-DETR and (where ffmpeg exists) a lavfi test source instead of
//! go2rtc. A real WebSocket client plays Node.

use std::fmt::Write as _;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use dd_daemon::lifecycle::{Daemon, DaemonParts};
use dd_daemon::pipeline::{DetectorSlot, InputFactory, PipelineOptions};
use dd_daemon::protocol::{
    Ack, CameraConfig, CameraPose, CameraState, ConfigUpdate, DaemonEnvelope, DaemonFrame,
    DaemonMessage, DetectionSettings, EndReason, ModelInfo, ModelInput, NodeMessage, Pause,
    PauseReason, Resume, TrackClass,
};
use dd_daemon::spool::{Spool, SpoolLimits};
use dd_ingest::{HwAccel, Input, ffmpeg_command};
use dd_vision::classes::ObjectClass;
use dd_vision::detector::{BBox, Detection, Detector};
use dd_vision::fake::FakeDetector;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const TOKEN: &str = "test-token-0123456789abcdefghijklmnopqrstuv";
type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn ffmpeg_available() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn settings() -> DetectionSettings {
    DetectionSettings {
        classes: vec![
            TrackClass::Dog,
            TrackClass::Cat,
            TrackClass::Person,
            TrackClass::Bird,
        ],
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
    }
}

fn camera(id: &str) -> CameraConfig {
    CameraConfig {
        camera_id: id.to_owned(),
        input_url: format!("rtsp://127.0.0.1:1/{id}_sub?video"),
        main_input_url: None,
        audio_input_url: None,
        enabled: true,
        paused: false,
        pose: CameraPose {
            moving: false,
            preset_id: None,
            pose_epoch: 0,
        },
        detection: None,
    }
}

fn runtime(cameras: Vec<CameraConfig>) -> ConfigUpdate {
    ConfigUpdate {
        rev: 1,
        settings: settings(),
        zones: vec![],
        cameras,
    }
}

fn lavfi() -> InputFactory {
    Arc::new(|_cam: &CameraConfig| {
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi("testsrc2=size=640x360:rate=20"),
            HwAccel::None,
        ))
    })
}

fn model() -> ModelInfo {
    ModelInfo {
        name: "fake".into(),
        sha256: "0".repeat(64),
        input: ModelInput {
            width: 384,
            height: 384,
        },
    }
}

async fn start(spool: &Path, detector: DetectorSlot, cameras: Vec<CameraConfig>) -> Daemon {
    Daemon::start(DaemonParts {
        port: 0,
        token: TOKEN.into(),
        spool_dir: spool.to_owned(),
        model: model(),
        detector,
        runtime: runtime(cameras),
        pipeline: PipelineOptions::new(lavfi()),
        audio: None,
        embed: None,
    })
    .await
    .expect("daemon starts")
}

async fn connect(daemon: &Daemon) -> Ws {
    let mut req = format!("ws://{}/v1/ws", daemon.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    let (ws, _) = connect_async(req).await.expect("ws connects");
    ws
}

async fn send(ws: &mut Ws, msg: &NodeMessage) {
    ws.send(Message::text(serde_json::to_string(msg).unwrap()))
        .await
        .unwrap();
}

/// Next daemon frame (skipping control frames); `None` on close or timeout.
async fn next_frame(ws: &mut Ws, timeout: Duration) -> Option<Vec<DaemonEnvelope>> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let msg = tokio::time::timeout_at(deadline, ws.next())
            .await
            .ok()??
            .ok()?;
        match msg {
            Message::Text(t) => {
                let frame: DaemonFrame = serde_json::from_str(&t).expect("valid daemon frame");
                assert!(!frame.0.is_empty(), "frames hold at least one envelope");
                for env in &frame.0 {
                    assert_eq!(env.seq.is_some(), env.body.is_spooled(), "seq iff spooled");
                }
                return Some(frame.0);
            }
            Message::Close(_) => return None,
            _ => {}
        }
    }
}

/// Reads envelopes (acking spooled ones) until `done` holds for one; returns all seen.
async fn read_until(
    ws: &mut Ws,
    timeout: Duration,
    mut done: impl FnMut(&DaemonMessage) -> bool,
) -> Vec<DaemonEnvelope> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut seen = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        let Some(frame) = next_frame(ws, left).await else {
            let kinds: Vec<String> = seen
                .iter()
                .map(|e: &DaemonEnvelope| kind(&e.body))
                .collect();
            panic!("timed out; seen: {kinds:?}");
        };
        let max_seq = frame.iter().filter_map(|e| e.seq).max();
        let hit = frame.iter().any(|e| done(&e.body));
        seen.extend(frame);
        if let Some(up_to_seq) = max_seq {
            send(ws, &NodeMessage::Ack(Ack { up_to_seq })).await;
        }
        if hit {
            return seen;
        }
    }
}

fn kind(m: &DaemonMessage) -> String {
    match m {
        DaemonMessage::Hello(_) => "hello".into(),
        DaemonMessage::TrackStart(_) => "track.start".into(),
        DaemonMessage::TrackUpdate(_) => "track.update".into(),
        DaemonMessage::TrackEnd(e) => format!("track.end:{:?}", e.reason),
        DaemonMessage::CameraState(s) => format!("camera.state:{:?}", s.state),
        DaemonMessage::Health(_) => "health".into(),
        DaemonMessage::Paused(_) => "paused".into(),
        DaemonMessage::AudioState(s) => format!("audio.state:{:?}", s.state),
        DaemonMessage::BarkStart(_) => "bark.start".into(),
        DaemonMessage::BarkEnd(e) => format!("bark.end:{:?}", e.end_reason),
        DaemonMessage::TrackEmbedding(_) => "track.embedding".into(),
        DaemonMessage::Motion(_) => "motion".into(),
        DaemonMessage::BehaviourResult(_) => "behaviour.result".into(),
    }
}

fn is_state(m: &DaemonMessage, state: CameraState) -> bool {
    matches!(m, DaemonMessage::CameraState(s) if s.state == state)
}

fn jsonl_files(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .is_ok_and(|e| e.file_name().to_string_lossy().ends_with(".jsonl"))
        })
        .count()
}

/// A dog walking right, `step` frames into its walk.
fn dog(step: u64) -> Vec<Detection> {
    #[allow(clippy::cast_precision_loss)]
    let x = (0.1 + 0.01 * step as f32).min(0.7);
    vec![Detection::new(
        ObjectClass::Dog,
        0.9,
        BBox::new(x, 0.4, 0.2, 0.25),
    )]
}

async fn raw_get(
    addr: std::net::SocketAddr,
    path: &str,
    headers: &[(&str, String)],
) -> (u16, String) {
    let mut s = TcpStream::connect(addr).await.unwrap();
    let mut req = format!("GET {path} HTTP/1.1\r\nConnection: close\r\n");
    for (k, v) in headers {
        let _ = write!(req, "{k}: {v}\r\n");
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    let body = text.split("\r\n\r\n").nth(1).unwrap_or_default().to_owned();
    (status, body)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn health_and_ws_require_the_token_loopback_host_and_no_origin() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = start(dir.path(), Err("model file not found: x".into()), vec![]).await;
    let addr = daemon.addr;
    let host = ("Host", addr.to_string());
    let bearer = ("Authorization", format!("Bearer {TOKEN}"));

    let (status, body) = raw_get(addr, "/v1/health", &[host.clone(), bearer.clone()]).await;
    assert_eq!(status, 200);
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json["bootId"], daemon.boot_id.to_string());
    assert_eq!(json["ep"]["active"], "none");
    assert_eq!(json["ep"]["error"], "model file not found: x");

    assert_eq!(
        raw_get(addr, "/v1/health", std::slice::from_ref(&host))
            .await
            .0,
        401
    );
    let wrong = ("Authorization", "Bearer nope".to_owned());
    assert_eq!(
        raw_get(addr, "/v1/health", &[host.clone(), wrong]).await.0,
        401
    );
    let origin = ("Origin", "http://127.0.0.1".to_owned());
    assert_eq!(
        raw_get(addr, "/v1/health", &[host.clone(), bearer.clone(), origin])
            .await
            .0,
        403
    );
    let foreign = ("Host", format!("evil.example:{}", addr.port()));
    assert_eq!(
        raw_get(addr, "/v1/health", &[foreign, bearer.clone()])
            .await
            .0,
        403
    );
    assert_eq!(raw_get(addr, "/v1/other", &[host, bearer]).await.0, 404);

    // A browser-style upgrade (Origin) is refused before the handshake.
    let mut req = format!("ws://{addr}/v1/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    req.headers_mut()
        .insert("origin", "http://localhost".parse().unwrap());
    let err = connect_async(req).await.expect_err("origin refused");
    assert!(err.to_string().contains("403"), "{err}");
    let req = format!("ws://{addr}/v1/ws").into_client_request().unwrap();
    let err = connect_async(req).await.expect_err("token required");
    assert!(err.to_string().contains("401"), "{err}");

    daemon.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hello_replay_ack_single_client_and_config() {
    let dir = tempfile::tempdir().unwrap();
    // No detector: the camera reports `error` (spooled) and no ffmpeg is started.
    let daemon = start(
        dir.path(),
        Err("model hash mismatch: a".into()),
        vec![camera("cam1")],
    )
    .await;
    // Let the pipeline spool the camera's first state.
    tokio::time::sleep(Duration::from_millis(300)).await;

    let mut a = connect(&daemon).await;
    let first = next_frame(&mut a, Duration::from_secs(5)).await.unwrap();
    let DaemonMessage::Hello(hello) = &first[0].body else {
        panic!("hello first, got {:?}", first[0].body);
    };
    assert_eq!(first.len(), 1);
    assert_eq!(
        hello.protocol_version,
        dd_daemon::protocol::PROTOCOL_VERSION
    );
    assert_eq!(hello.boot_id, daemon.boot_id);
    assert_eq!(hello.cameras.len(), 1);
    let replay = next_frame(&mut a, Duration::from_secs(5)).await.unwrap();
    assert_eq!(replay.len(), 1);
    assert!(is_state(&replay[0].body, CameraState::Error));
    assert_eq!(replay[0].seq, Some(1));
    let health = next_frame(&mut a, Duration::from_secs(5)).await.unwrap();
    assert!(
        matches!(health[0].body, DaemonMessage::Health(_)),
        "health ends the replay"
    );

    // Pings are answered.
    a.send(Message::Ping("p".into())).await.unwrap();
    let pong = tokio::time::timeout(Duration::from_secs(5), a.next())
        .await
        .unwrap();
    assert!(matches!(pong, Some(Ok(Message::Pong(_)))), "{pong:?}");

    // A second client replaces the first and gets the unacked replay again.
    let mut b = connect(&daemon).await;
    assert!(
        next_frame(&mut a, Duration::from_secs(5)).await.is_none(),
        "first client closed"
    );
    let hello_b = next_frame(&mut b, Duration::from_secs(5)).await.unwrap();
    assert!(matches!(hello_b[0].body, DaemonMessage::Hello(_)));
    let replay_b = next_frame(&mut b, Duration::from_secs(5)).await.unwrap();
    assert_eq!(replay_b[0].id, replay[0].id, "same envelope id on replay");
    assert_eq!(jsonl_files(dir.path()), 1);
    send(&mut b, &NodeMessage::Ack(Ack { up_to_seq: 1 })).await;

    // Pause of an unknown camera still gets its reply; removing the camera reports disabled.
    send(
        &mut b,
        &NodeMessage::Pause(Pause {
            request_id: "r1".into(),
            camera_id: "nope".into(),
            reason: PauseReason::Talk,
        }),
    )
    .await;
    read_until(
        &mut b,
        Duration::from_secs(5),
        |m| matches!(m, DaemonMessage::Paused(p) if p.request_id == "r1"),
    )
    .await;
    send(&mut b, &NodeMessage::Config(runtime(vec![]))).await;
    let seen = read_until(&mut b, Duration::from_secs(5), |m| {
        is_state(m, CameraState::Disabled)
    })
    .await;
    let disabled = seen
        .iter()
        .find(|e| is_state(&e.body, CameraState::Disabled))
        .unwrap();
    assert_eq!(disabled.seq, Some(2), "seq continues");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(jsonl_files(dir.path()), 0, "acked segments deleted");

    daemon.shutdown().await;
    // Seq survives a restart with an empty spool.
    let spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
    assert_eq!(spool.last_seq(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lavfi_dog_track_lifecycle_pause_resume_and_shutdown_flush() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    // A dog for detector calls 5..30 (~5 fps idle, then 10 fps active), then nothing, then a
    // dog again from call 120 on that is still there at shutdown.
    let detector: Box<dyn Detector> = Box::new(FakeDetector::from_fn(|i| {
        if (5..30).contains(&i) {
            dog(i - 5)
        } else if i >= 120 {
            dog(i - 120)
        } else {
            vec![]
        }
    }));
    let daemon = start(dir.path(), Ok(detector), vec![camera("cam1")]).await;
    let mut ws = connect(&daemon).await;

    let seen = read_until(&mut ws, Duration::from_secs(30), |m| {
        matches!(m, DaemonMessage::TrackEnd(_))
    })
    .await;
    let kinds: Vec<String> = seen.iter().map(|e| kind(&e.body)).collect();
    assert!(matches!(seen[0].body, DaemonMessage::Hello(_)), "{kinds:?}");
    let pos = |k: &str| kinds.iter().position(|x| x == k);
    let analysing = pos("camera.state:Analysing").expect("analysing");
    let start = pos("track.start").expect("track.start");
    let update = pos("track.update").expect("track.update");
    let end = pos("track.end:Lost").expect("track.end lost");
    assert!(
        analysing < start && start < update && update < end,
        "{kinds:?}"
    );
    let DaemonMessage::TrackStart(ts) = &seen[start].body else {
        unreachable!()
    };
    assert_eq!(ts.camera_id, "cam1");
    assert_eq!(ts.class, TrackClass::Dog);
    let DaemonMessage::TrackEnd(te) = &seen[end].body else {
        unreachable!()
    };
    assert_eq!(te.track_id, ts.track_id);
    assert!(
        te.stats.max_score > 0.89 && te.stats.samples >= 2,
        "{:?}",
        te.stats
    );
    for e in &seen {
        if let DaemonMessage::TrackUpdate(u) = &e.body {
            assert_eq!(u.track_id, ts.track_id);
            for s in &u.samples {
                assert!(s.bbox.iter().all(|v| (0.0..=1.0).contains(v)));
            }
        }
    }

    // Pause: tracks end, ffmpeg exits, then `paused`.
    send(
        &mut ws,
        &NodeMessage::Pause(Pause {
            request_id: "talk-1".into(),
            camera_id: "cam1".into(),
            reason: PauseReason::Talk,
        }),
    )
    .await;
    let seen = read_until(&mut ws, Duration::from_secs(5), |m| {
        matches!(m, DaemonMessage::Paused(_))
    })
    .await;
    let kinds: Vec<String> = seen.iter().map(|e| kind(&e.body)).collect();
    let paused_state = kinds
        .iter()
        .position(|k| k == "camera.state:Paused")
        .expect("paused state");
    assert_eq!(kinds.last().map(String::as_str), Some("paused"));
    assert!(paused_state < kinds.len() - 1);

    send(
        &mut ws,
        &NodeMessage::Resume(Resume {
            camera_id: "cam1".into(),
        }),
    )
    .await;
    read_until(&mut ws, Duration::from_secs(10), |m| {
        is_state(m, CameraState::Analysing)
    })
    .await;

    // The second dog: wait for its start, then shut down without acking further.
    read_until(&mut ws, Duration::from_secs(40), |m| {
        matches!(m, DaemonMessage::TrackStart(_))
    })
    .await;
    drop(ws);
    daemon.shutdown().await;
    let spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
    let left = spool.unacked().unwrap();
    assert!(
        left.iter().any(
            |e| matches!(&e.body, DaemonMessage::TrackEnd(t) if t.reason == EndReason::Shutdown)
        ),
        "shutdown end spooled: {:?}",
        left.iter().map(|e| kind(&e.body)).collect::<Vec<_>>()
    );
}
