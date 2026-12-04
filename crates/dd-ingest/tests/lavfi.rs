//! End to end through a real ffmpeg reading lavfi sources in real time: geometry, pixel order,
//! the 10 fps sub decode and the 5 fps main canvas, the idle/active sampler, timestamps and
//! restart after ffmpeg exits. Every test passes without doing anything when ffmpeg is not on
//! PATH (CI installs it).

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use dd_ingest::clock::now_ms;
use dd_ingest::{
    CameraIngest, CommandSpec, EventSink, Frame, HwAccel, IngestConfig, IngestEvent, IngestState,
    Input, MAIN_CANVAS, Mailbox, SUB_OUTPUT, SamplerConfig, SamplerControl, SupervisorTiming,
    ffmpeg_command, main_canvas_command,
};

const FRAME_BYTES: usize = SUB_OUTPUT.frame_bytes();

type Events = Arc<Mutex<Vec<IngestEvent>>>;

fn have_ffmpeg() -> bool {
    let ok = ffmpeg_sidecar::command::ffmpeg_is_installed();
    if !ok {
        eprintln!("ffmpeg not on PATH: skipping the lavfi test");
    }
    ok
}

fn start(graph: &str, control: Arc<SamplerControl>) -> (CameraIngest, Events) {
    start_command(
        ffmpeg_command("ffmpeg", &Input::lavfi(graph), HwAccel::None),
        SamplerConfig::default(),
        control,
    )
}

fn start_command(
    command: CommandSpec,
    sampler: SamplerConfig,
    control: Arc<SamplerControl>,
) -> (CameraIngest, Events) {
    let events: Events = Arc::default();
    let sink: EventSink = {
        let events = Arc::clone(&events);
        Arc::new(move |e| events.lock().unwrap().push(e))
    };
    let ingest = CameraIngest::start(
        IngestConfig {
            camera_id: "lavfi".into(),
            command,
            sampler,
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
fn main_canvas_decodes_1280x720_at_5_fps_with_tile_and_crop_sampling() {
    if !have_ffmpeg() {
        return;
    }
    let control = Arc::new(SamplerControl::default());
    let tiles_and_crops = SamplerConfig {
        idle_fps: 1.0,
        active_fps: 5.0,
    };
    // A 1080p source scaled down onto the canvas, as the main stream would be.
    let command = main_canvas_command(
        "ffmpeg",
        &Input::lavfi("testsrc2=size=1920x1080:rate=15"),
        HwAccel::None,
    );
    let (ingest, events) = start_command(command, tiles_and_crops, Arc::clone(&control));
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
        (1280, 720, 2_764_800)
    );
    assert_eq!(frame.data.len(), MAIN_CANVAS.frame_bytes());
    assert!(
        frame.data.iter().any(|b| *b != frame.data[0]),
        "testsrc2 is not uniform"
    );
    assert!((now_ms() - frame.ts_ms).abs() < 2_000, "timestamp near now");

    // Idle: ffmpeg decodes 5 fps, the sampler forwards the 1 fps tile rate.
    let (decoded, forwarded) = rates(&ingest, 4.0);
    assert!((4.0..=6.0).contains(&decoded), "decoded {decoded} fps");
    assert!(
        (0.5..=1.75).contains(&forwarded),
        "idle forwarded {forwarded} fps"
    );

    // Crop targets: every decoded frame.
    control.set_dog_active(true, now_ms());
    let (_, forwarded) = rates(&ingest, 3.0);
    assert!(
        (4.0..=6.0).contains(&forwarded),
        "active forwarded {forwarded} fps"
    );

    // Consecutive forwarded frames are about 200 ms apart per decoded frame.
    let a = next_frame(&ingest);
    let b = next_frame(&ingest);
    let frames = i64::try_from(b.frame_num - a.frame_num).unwrap();
    assert!(frames >= 1);
    let spacing = (b.ts_ms - a.ts_ms) / frames;
    assert!((150..=250).contains(&spacing), "spacing {spacing} ms");

    assert_eq!(ingest.stats().decode_restarts, 0);
    ingest.stop();
    let ev = events.lock().unwrap();
    assert!(
        !ev.iter().any(|e| e.state == IngestState::StreamError),
        "{ev:#?}"
    );
}

/// The `VideoToolbox` scale chain as `main_canvas_command` builds it for the main stream when
/// ffmpeg cannot start it (here: lavfi frames are not GPU surfaces, so the filter graph fails
/// with "Impossible to convert"; an ffmpeg without `scale_vt` fails with "No such filter"):
/// the supervisor switches to the software fallback once and frames flow (task #109).
#[test]
fn a_gpu_scale_chain_that_cannot_start_falls_back_to_the_software_scale() {
    if !have_ffmpeg() {
        return;
    }
    let software = main_canvas_command(
        "ffmpeg",
        &Input::lavfi("testsrc2=size=1920x1080:rate=15"),
        HwAccel::None,
    );
    let mut command = software.clone();
    let vf = command.args.iter().position(|a| a == "-vf").unwrap();
    command.args[vf + 1] = "fps=5,scale_vt=w=1280:h=720,hwdownload,format=nv12,format=rgb24".into();
    command.fallback_args = Some(software.args);
    let (ingest, events) = start_command(
        command,
        SamplerConfig::default(),
        Arc::new(SamplerControl::default()),
    );
    let frame = next_frame(&ingest);
    assert_eq!((frame.width, frame.height), (1280, 720));
    let ev = events.lock().unwrap().clone();
    let errors: Vec<_> = ev
        .iter()
        .filter(|e| e.state == IngestState::StreamError)
        .collect();
    assert_eq!(
        errors.len(),
        1,
        "one failed GPU run, then software: {ev:#?}"
    );
    ingest.stop();
}

/// The real GPU chain (`-hwaccel_output_format videotoolbox_vld`, `scale_vt`, `hwdownload`) on
/// an H.264 2560x1440 file standing in for the main stream: 1280x720 rgb24 frames close to the
/// software-scaled ones. Skipped where ffmpeg has no `scale_vt` or `libx264` (not macOS).
#[test]
fn videotoolbox_gpu_scale_matches_the_software_canvas() {
    if !have_ffmpeg() {
        return;
    }
    let filters = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-filters"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    if !filters.contains(" scale_vt ") {
        eprintln!("ffmpeg has no scale_vt: skipping the GPU scale test");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("main.mp4");
    let encoded = std::process::Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "smptehdbars=size=2560x1440:rate=15",
            "-t",
            "2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-bf",
            "0",
        ])
        .arg(&src)
        .status()
        .is_ok_and(|s| s.success());
    if !encoded {
        eprintln!("could not encode H.264 (no libx264?): skipping the GPU scale test");
        return;
    }
    let src_str = src.to_str().unwrap().to_owned();

    // The RTSP main command with VideoToolbox, pointed at the looping file instead.
    let rtsp = Input::rtsp("rtsp://127.0.0.1:8554/garden_main?video").unwrap();
    let mut command = main_canvas_command("ffmpeg", &rtsp, HwAccel::VideoToolbox);
    assert!(command.fallback_args.is_some());
    let mut args = Vec::new();
    let mut it = command.args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            // RTSP-only input options; arrival-time stamps would defeat -re on a file.
            "-rtsp_transport" | "-timeout" | "-use_wallclock_as_timestamps" => {
                it.next();
            }
            "-i" => {
                it.next();
                args.extend(["-re", "-stream_loop", "-1", "-i"].map(String::from));
                args.push(src_str.clone());
            }
            _ => args.push(a.clone()),
        }
    }
    command.args = args;
    command.fallback_args = None; // must work without it
    let (ingest, events) = start_command(
        command,
        SamplerConfig::default(),
        Arc::new(SamplerControl::default()),
    );
    let gpu = next_frame(&ingest);
    assert_eq!(
        (gpu.width, gpu.height, gpu.data.len()),
        (1280, 720, MAIN_CANVAS.frame_bytes())
    );
    ingest.stop();
    let ev = events.lock().unwrap().clone();
    assert!(
        !ev.iter().any(|e| e.state == IngestState::StreamError),
        "{ev:#?}"
    );

    // The software canvas of the same (static) picture.
    let out = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-i", &src_str])
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=1280:720:flags=bilinear,format=rgb24",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        ])
        .output()
        .unwrap();
    assert_eq!(out.stdout.len(), gpu.data.len());
    let total: u64 = gpu
        .data
        .iter()
        .zip(&out.stdout)
        .map(|(a, b)| u64::from(a.abs_diff(*b)))
        .sum();
    let mean = total as f64 / gpu.data.len() as f64;
    assert!(mean < 4.0, "mean abs difference {mean:.2} per channel");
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
