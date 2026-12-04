//! End to end through a real ffmpeg reading lavfi sources in real time: geometry, pixel order,
//! the 10 fps decode, the idle/active sampler, timestamps and restart after ffmpeg exits.
//! Every test passes without doing anything when ffmpeg is not on PATH (CI installs it).

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use dd_ingest::clock::now_ms;
use dd_ingest::{
    CameraIngest, EventSink, FRAME_BYTES, Frame, HwAccel, IngestConfig, IngestEvent, IngestState,
    Input, Mailbox, SamplerConfig, SamplerControl, SupervisorTiming, ffmpeg_command,
};

type Events = Arc<Mutex<Vec<IngestEvent>>>;

fn have_ffmpeg() -> bool {
    let ok = ffmpeg_sidecar::command::ffmpeg_is_installed();
    if !ok {
        eprintln!("ffmpeg not on PATH: skipping the lavfi test");
    }
    ok
}

fn start(graph: &str, control: Arc<SamplerControl>) -> (CameraIngest, Events) {
    let events: Events = Arc::default();
    let sink: EventSink = {
        let events = Arc::clone(&events);
        Arc::new(move |e| events.lock().unwrap().push(e))
    };
    let ingest = CameraIngest::start(
        IngestConfig {
            camera_id: "lavfi".into(),
            command: ffmpeg_command("ffmpeg", &Input::lavfi(graph), HwAccel::None),
            sampler: SamplerConfig::default(),
            timing: SupervisorTiming {
                backoff_initial: Duration::from_millis(100),
                ..SupervisorTiming::default()
            },
        },
        Arc::new(Mailbox::new()),
        control,
        sink,
    )
    .unwrap();
    (ingest, events)
}

fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn next_frame(ingest: &CameraIngest) -> Frame {
    let mut frame = None;
    wait_until("a frame", || {
        frame = ingest.mailbox().take();
        frame.is_some()
    });
    frame.unwrap()
}

/// Decoded and forwarded frames per second over `secs`.
fn rates(ingest: &CameraIngest, secs: f64) -> (f64, f64) {
    let a = ingest.stats();
    let t = Instant::now();
    thread::sleep(Duration::from_secs_f64(secs));
    let b = ingest.stats();
    let dt = t.elapsed().as_secs_f64();
    (
        (b.frames_decoded - a.frames_decoded) as f64 / dt,
        (b.frames_forwarded - a.frames_forwarded) as f64 / dt,
    )
}

#[test]
fn decodes_384_rgb24_at_10_fps_with_idle_and_active_sampling() {
    if !have_ffmpeg() {
        return;
    }
    let control = Arc::new(SamplerControl::default());
    let (ingest, events) = start("testsrc2=size=640x360:rate=20", Arc::clone(&control));
    wait_until("analysing", || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.state == IngestState::Analysing)
    });

    let frame = next_frame(&ingest);
    assert_eq!(
        (frame.width, frame.height, frame.data.len()),
        (384, 384, FRAME_BYTES)
    );
    assert!(
        frame.data.iter().any(|b| *b != frame.data[0]),
        "testsrc2 is not uniform"
    );
    assert!((now_ms() - frame.ts_ms).abs() < 2_000, "timestamp near now");

    // Idle: ffmpeg decodes 10 fps, the sampler forwards 5.
    let (decoded, forwarded) = rates(&ingest, 3.0);
    assert!((8.0..=12.0).contains(&decoded), "decoded {decoded} fps");
    assert!(
        (3.5..=6.5).contains(&forwarded),
        "idle forwarded {forwarded} fps"
    );

    // A dog track: every frame.
    control.set_dog_active(true, now_ms());
    let (_, forwarded) = rates(&ingest, 3.0);
    assert!(
        (8.0..=12.0).contains(&forwarded),
        "active forwarded {forwarded} fps"
    );

    // Timestamps of consecutive forwarded frames increase by about 100 ms.
    let a = next_frame(&ingest);
    let b = next_frame(&ingest);
    assert!(b.ts_ms > a.ts_ms);
    assert!(b.frame_num > a.frame_num);

    let s = ingest.stats();
    assert_eq!(s.decode_restarts, 0);
    assert!(s.last_frame_ms.is_some());
    ingest.stop();
    let ev = events.lock().unwrap();
    assert_eq!(ev.last().unwrap().state, IngestState::Stopped);
    assert!(
        !ev.iter().any(|e| e.state == IngestState::StreamError),
        "{ev:#?}"
    );
}

#[test]
fn pixels_are_rgb_in_that_order() {
    if !have_ffmpeg() {
        return;
    }
    let (ingest, _) = start(
        "color=c=red:size=640x360:rate=20",
        Arc::new(SamplerControl::default()),
    );
    let frame = next_frame(&ingest);
    ingest.stop();
    let mid = (192 * 384 + 192) * 3;
    let (r, g, b) = (frame.data[mid], frame.data[mid + 1], frame.data[mid + 2]);
    assert!(r > 230 && g < 25 && b < 25, "rgb = {r},{g},{b}");
}

#[test]
fn restarts_after_ffmpeg_exits_and_reanchors() {
    if !have_ffmpeg() {
        return;
    }
    let (ingest, events) = start(
        "testsrc2=size=640x360:rate=20:duration=1",
        Arc::new(SamplerControl::default()),
    );
    wait_until("a second analysing run", || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.state == IngestState::Analysing && e.run >= 2)
    });
    let frame = next_frame(&ingest);
    assert!(frame.run >= 2);
    assert!(ingest.stats().decode_restarts >= 1);
    ingest.stop();
    let ev = events.lock().unwrap();
    let err = ev
        .iter()
        .find(|e| e.state == IngestState::StreamError)
        .unwrap();
    assert!(
        err.reason.as_deref().unwrap().starts_with("ffmpeg exited"),
        "{err:?}"
    );
}

/// Manual check against a go2rtc restream (never a real camera), e.g. the dev go2rtc in front
/// of `pnpm fake-camera`:
/// `DD_INGEST_TEST_RTSP='rtsp://127.0.0.1:28554/fake-1_sub?video' cargo test -p dd-ingest
/// --test lavfi rtsp_restream -- --nocapture`. Skipped when the variable is unset.
#[test]
fn rtsp_restream_from_env() {
    let Ok(url) = std::env::var("DD_INGEST_TEST_RTSP") else {
        return;
    };
    if !have_ffmpeg() {
        return;
    }
    let events: Events = Arc::default();
    let sink: EventSink = {
        let events = Arc::clone(&events);
        Arc::new(move |e| events.lock().unwrap().push(e))
    };
    let input = Input::rtsp(url).expect("rtsp URL without credentials");
    let ingest = CameraIngest::start(
        IngestConfig {
            camera_id: "rtsp".into(),
            command: ffmpeg_command("ffmpeg", &input, HwAccel::None),
            sampler: SamplerConfig::default(),
            timing: SupervisorTiming::default(),
        },
        Arc::new(Mailbox::new()),
        Arc::new(SamplerControl::default()),
        sink,
    )
    .unwrap();
    let frame = next_frame(&ingest);
    assert_eq!(frame.data.len(), FRAME_BYTES);
    let (decoded, forwarded) = rates(&ingest, 5.0);
    let lag = now_ms() - next_frame(&ingest).ts_ms;
    eprintln!("decoded {decoded:.1} fps, forwarded {forwarded:.1} fps, frame lag {lag} ms");
    assert!((8.0..=12.0).contains(&decoded), "decoded {decoded} fps");
    ingest.stop();
    let ev = events.lock().unwrap();
    assert!(
        !ev.iter().any(|e| e.state == IngestState::StreamError),
        "{ev:#?}"
    );
}
