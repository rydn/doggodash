//! The pipeline alone (no server): PTZ pose handling and config-driven pause, with a lavfi source
//! and a `FakeDetector` that always sees a dog.

use std::sync::Arc;
use std::time::{Duration, Instant};

use dd_daemon::health::HealthState;
use dd_daemon::pipeline::{Command, Outbox, Pipeline, PipelineOptions};
use dd_daemon::protocol::{
    CameraConfig, CameraPose, CameraState, ConfigUpdate, DaemonMessage, DetectionSettings,
    EndReason, EpStatus, Pose, TrackClass,
};
use dd_daemon::server::HubIn;
use dd_ingest::{HwAccel, Input, ffmpeg_command};
use dd_vision::classes::ObjectClass;
use dd_vision::detector::{BBox, Detection};
use dd_vision::fake::FakeDetector;
use tokio::sync::mpsc;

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
            spool_max_mb: 256,
            spool_max_age_days: 7,
        },
        zones: vec![],
        cameras: vec![CameraConfig {
            camera_id: "ptz".into(),
            input_url: "rtsp://127.0.0.1:1/ptz_sub?video".into(),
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
