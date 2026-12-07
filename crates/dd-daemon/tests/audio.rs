//! End-to-end tests of the daemon's audio pipeline in-process: the real server, hub, spool and
//! `dd-audio` thread, the `ToneTagger` instead of `YAMNet` and (where ffmpeg exists) a lavfi
//! `aevalsrc` of 1 kHz + 2 kHz bursts instead of the go2rtc loopback. Synthetic audio only. No
//! detector, so no video ffmpeg runs. A real WebSocket client plays Node.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use dd_audio::model::{Tagger, ToneTagger};
use dd_daemon::audio::{AudioInputFactory, AudioOptions, TaggerSlot};
use dd_daemon::lifecycle::{AudioParts, Daemon, DaemonParts};
use dd_daemon::pipeline::{InputFactory, PipelineOptions};
use dd_daemon::protocol::{
    Ack, AudioSettings, AudioState, BarkEndReason, BarkKind, CameraConfig, CameraPose,
    ConfigUpdate, DaemonEnvelope, DaemonFrame, DaemonMessage, DetectionSettings, ModelInfo,
    ModelInput, NodeMessage, Pause, PauseReason, Resume, TrackClass,
};
use dd_ingest::{HwAccel, Input, audio_command, ffmpeg_command};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const TOKEN: &str = "test-token-0123456789abcdefghijklmnopqrstuv";
type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Five 150 ms bursts of 1 kHz + 2 kHz (0.25 each) 600 ms apart at the start of every 6 s, over
/// -65 dBFS noise. `+0*11811` tags this test's ffmpeg command line for `pgrep`.
const BURSTS: &str = "aevalsrc=exprs='0.25*(sin(2*PI*1000*t)+sin(2*PI*2000*t))*lt(mod(t,0.6),0.15)*lt(mod(t,6),2.9)+0.001*(2*random(0)-1)+0*11811':s=16000";
const MARKER: &str = "aevalsrc=exprs=.*11811";

fn ffmpeg_available() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Whether an ffmpeg of this test is still running.
fn bursts_ffmpeg_running() -> bool {
    std::process::Command::new("pgrep")
        .args(["-f", MARKER])
        .stdout(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn audio_settings(enabled: bool) -> AudioSettings {
    AudioSettings {
        enabled,
        // Short close and merge times so the bout ends quickly.
        close_quiet_ms: 1000,
        merge_gap_ms: 1500,
        ..AudioSettings::default()
    }
}

fn settings(audio: AudioSettings) -> DetectionSettings {
    DetectionSettings {
        classes: vec![TrackClass::Dog],
        min_score: 0.5,
        threshold: 0.7,
        min_area: 0.0004,
        max_area: 0.6,
        idle_fps: 5.0,
        active_fps: 10.0,
        tile_fps: 1.0,
        crop_fps: 5.0,
        audio,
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
        audio_input_url: Some(format!("rtsp://127.0.0.1:1/{id}_sub?audio")),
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

fn runtime(audio: AudioSettings, cameras: Vec<CameraConfig>) -> ConfigUpdate {
    ConfigUpdate {
        rev: 1,
        settings: settings(audio),
        zones: vec![],
        cameras,
    }
}

fn video_lavfi() -> InputFactory {
    Arc::new(|_cam: &CameraConfig| {
        Ok(ffmpeg_command(
            "ffmpeg",
            &Input::lavfi("testsrc2=size=640x360:rate=20"),
            HwAccel::None,
        ))
    })
}

fn audio_lavfi() -> AudioInputFactory {
    Arc::new(|_url: &str| Ok(audio_command(Path::new("ffmpeg"), &Input::lavfi(BURSTS))))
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

fn tone() -> Box<dyn Tagger> {
    Box::new(ToneTagger::new(1000.0))
}

async fn start(spool: &Path, audio: Option<TaggerSlot>, cameras: Vec<CameraConfig>) -> Daemon {
    Daemon::start(DaemonParts {
        port: 0,
        token: TOKEN.into(),
        spool_dir: spool.to_owned(),
        model: model(),
        // No detector: the camera reports `error` and no video ffmpeg runs.
        detector: Err("no detector in the audio tests".into()),
        runtime: runtime(audio_settings(true), cameras),
        pipeline: PipelineOptions::new(video_lavfi()),
        audio: audio.map(|tagger| AudioParts {
            tagger,
            options: AudioOptions::new(audio_lavfi()),
        }),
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

/// Reads envelopes (acking spooled ones when `ack`) until `done` holds for one; returns all
/// seen.
async fn read_until(
    ws: &mut Ws,
    timeout: Duration,
    ack: bool,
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
        if ack && let Some(up_to_seq) = max_seq {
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
        DaemonMessage::TrackEnd(_) => "track.end".into(),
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

fn is_audio_state(m: &DaemonMessage, state: AudioState) -> bool {
    matches!(m, DaemonMessage::AudioState(s) if s.state == state)
}

fn is_bark_end(m: &DaemonMessage, reason: BarkEndReason) -> bool {
    matches!(m, DaemonMessage::BarkEnd(e) if e.end_reason == reason)
}

fn is_audio_message(m: &DaemonMessage) -> bool {
    matches!(
        m,
        DaemonMessage::AudioState(_) | DaemonMessage::BarkStart(_) | DaemonMessage::BarkEnd(_)
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lavfi_bursts_give_bark_episodes_pause_resume_disable_and_replay() {
    if !ffmpeg_available() {
        eprintln!("skipped: ffmpeg not found");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let daemon = start(dir.path(), Some(Ok(tone())), vec![camera("cam1")]).await;
    let mut ws = connect(&daemon).await;

    // The first bout: started, then ended after the quiet; not acked, so it stays spooled.
    let seen = read_until(&mut ws, Duration::from_secs(30), false, |m| {
        is_bark_end(m, BarkEndReason::Quiet)
    })
    .await;
    let end_env = check_first_bout(&seen);

    // Reconnect without acking: the bark.end is replayed with the same seq and id.
    drop(ws);
    let mut ws = connect(&daemon).await;
    let seen = read_until(&mut ws, Duration::from_secs(10), true, |m| {
        matches!(m, DaemonMessage::Health(_))
    })
    .await;
    let replayed = seen
        .iter()
        .find(|e| e.id == end_env.id)
        .expect("bark.end replayed");
    assert_eq!(replayed.seq, end_env.seq);
    assert_eq!(replayed.body, end_env.body);

    // Pause during the next bout: bark.end paused, then audio.state paused, ffmpeg gone.
    read_until(&mut ws, Duration::from_secs(15), true, |m| {
        matches!(m, DaemonMessage::BarkStart(_))
    })
    .await;
    send(
        &mut ws,
        &NodeMessage::Pause(Pause {
            request_id: "talk-1".into(),
            camera_id: "cam1".into(),
            reason: PauseReason::Talk,
        }),
    )
    .await;
    let seen = read_until(&mut ws, Duration::from_secs(5), true, |m| {
        is_audio_state(m, AudioState::Paused)
    })
    .await;
    let kinds: Vec<String> = seen.iter().map(|e| kind(&e.body)).collect();
    let ended = pos_in(&kinds, "bark.end:Paused").expect("bark.end paused");
    assert!(ended < kinds.len() - 1, "{kinds:?}");
    assert!(!bursts_ffmpeg_running(), "the audio ffmpeg has exited");
    let DaemonMessage::AudioState(state) = &seen.last().unwrap().body else {
        unreachable!()
    };
    assert_eq!(state.reason.as_deref(), Some("talk"));

    // Resume: listening again.
    send(
        &mut ws,
        &NodeMessage::Resume(Resume {
            camera_id: "cam1".into(),
        }),
    )
    .await;
    read_until(&mut ws, Duration::from_secs(10), true, |m| {
        is_audio_state(m, AudioState::Listening)
    })
    .await;

    // Audio disabled in the settings: off (disabled), no ffmpeg.
    send(
        &mut ws,
        &NodeMessage::Config(runtime(audio_settings(false), vec![camera("cam1")])),
    )
    .await;
    let seen = read_until(&mut ws, Duration::from_secs(5), true, |m| {
        is_audio_state(m, AudioState::Off)
    })
    .await;
    let DaemonMessage::AudioState(state) = &seen.last().unwrap().body else {
        unreachable!()
    };
    assert_eq!(state.reason.as_deref(), Some("disabled"));
    assert!(!bursts_ffmpeg_running(), "disabled: no ffmpeg");

    // Health keeps the counters of the stopped readers.
    let http = daemon_health_audio(&mut ws).await;
    assert_eq!(http.state, AudioState::Off);
    assert!(http.chunks_in > 50, "{http:?}");
    assert!(http.windows > 10 && http.windows_gated > 0, "{http:?}");
    assert!(http.infer_ms_p50.is_some() && http.level_dbfs_p50.is_some());

    drop(ws);
    daemon.shutdown().await;
    assert!(!bursts_ffmpeg_running());
}

/// Checks hello, the first health and the first bout; returns the `bark.end` envelope.
fn check_first_bout(seen: &[DaemonEnvelope]) -> DaemonEnvelope {
    let kinds: Vec<String> = seen.iter().map(|e| kind(&e.body)).collect();
    let DaemonMessage::Hello(hello) = &seen[0].body else {
        panic!("hello first: {kinds:?}");
    };
    let model = hello.audio_model.as_ref().expect("audio model in hello");
    assert_eq!(model.name, "tone");
    assert_eq!(model.head_version, None);
    let health = seen
        .iter()
        .find_map(|e| match &e.body {
            DaemonMessage::Health(h) => Some(h),
            _ => None,
        })
        .expect("health after the replay");
    let audio = health.cameras[0].audio.as_ref().expect("audio health");
    assert!(
        matches!(audio.state, AudioState::Starting | AudioState::Listening),
        "{audio:?}"
    );
    let pos = |k: &str| kinds.iter().position(|x| x == k);
    let listening = pos("audio.state:Listening").expect("listening");
    let start = pos("bark.start").expect("bark.start");
    let end = pos("bark.end:Quiet").expect("bark.end");
    assert!(listening < start && start < end, "{kinds:?}");
    let (DaemonMessage::BarkStart(bs), DaemonMessage::BarkEnd(be)) =
        (&seen[start].body, &seen[end].body)
    else {
        unreachable!()
    };
    assert_eq!(be.episode_id, bs.episode_id);
    assert_eq!(be.camera_id, "cam1");
    assert_eq!(be.kind, BarkKind::Bark);
    assert_eq!(be.tagger, "tone");
    assert!(
        (4..=6).contains(&be.bark_count),
        "5 bursts, bark_count {}",
        be.bark_count
    );
    assert!(be.peak_score > 0.9 && be.end_ms > be.start_ms, "{be:?}");
    assert!(
        be.end_ms - be.start_ms < 5_000,
        "the bout spans 2.55 s: {be:?}"
    );
    seen[end].clone()
}

fn pos_in(kinds: &[String], k: &str) -> Option<usize> {
    kinds.iter().position(|x| x == k)
}

/// The audio health of the first camera from the next periodic health (10 s at most).
async fn daemon_health_audio(ws: &mut Ws) -> dd_daemon::protocol::AudioHealth {
    let seen = read_until(ws, Duration::from_secs(15), true, |m| {
        matches!(m, DaemonMessage::Health(_))
    })
    .await;
    let DaemonMessage::Health(h) = &seen.last().unwrap().body else {
        unreachable!()
    };
    h.cameras[0].audio.clone().expect("audio health")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_audio_config_health_audio_is_null_and_no_audio_messages() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = start(dir.path(), None, vec![camera("cam1")]).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut ws = connect(&daemon).await;
    let seen = read_until(&mut ws, Duration::from_secs(5), true, |m| {
        matches!(m, DaemonMessage::Health(_))
    })
    .await;
    let DaemonMessage::Hello(hello) = &seen[0].body else {
        panic!("hello first");
    };
    assert_eq!(hello.audio_model, None);
    assert!(!seen.iter().any(|e| is_audio_message(&e.body)));
    let DaemonMessage::Health(h) = &seen.last().unwrap().body else {
        unreachable!()
    };
    assert_eq!(h.cameras.len(), 1);
    assert_eq!(h.cameras[0].audio, None);
    daemon.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tagger_that_failed_to_load_reports_no_model_and_keeps_running() {
    let dir = tempfile::tempdir().unwrap();
    let mut off = camera("cam2");
    off.audio_input_url = None;
    off.enabled = false;
    let daemon = start(
        dir.path(),
        Some(Err("model file not found: yamnet.onnx".into())),
        vec![camera("cam1"), off],
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut ws = connect(&daemon).await;
    let seen = read_until(&mut ws, Duration::from_secs(5), true, |m| {
        matches!(m, DaemonMessage::Health(_))
    })
    .await;
    let DaemonMessage::Hello(hello) = &seen[0].body else {
        panic!("hello first");
    };
    assert_eq!(hello.audio_model, None);
    let states: Vec<_> = seen
        .iter()
        .filter_map(|e| match &e.body {
            DaemonMessage::AudioState(s) => Some(s),
            _ => None,
        })
        .collect();
    assert_eq!(states.len(), 2, "{states:?}");
    assert_eq!(states[0].camera_id, "cam1");
    assert_eq!(states[0].state, AudioState::NoModel);
    assert_eq!(
        states[0].reason.as_deref(),
        Some("model file not found: yamnet.onnx")
    );
    assert_eq!(states[1].camera_id, "cam2");
    assert_eq!(states[1].state, AudioState::Off);
    let DaemonMessage::Health(h) = &seen.last().unwrap().body else {
        unreachable!()
    };
    let audio = h.cameras[0].audio.as_ref().expect("audio health");
    assert_eq!(audio.state, AudioState::NoModel);
    assert_eq!(audio.chunks_in, 0);
    assert_eq!(
        h.cameras[1].audio.as_ref().map(|a| a.state),
        Some(AudioState::Off)
    );
    daemon.shutdown().await;
}
