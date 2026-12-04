//! End to end through a real ffmpeg reading a lavfi sine in real time. Passes without doing
//! anything when ffmpeg is not on PATH (CI installs it). Synthetic audio only.

use std::path::Path;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dd_ingest::clock::now_ms;
use dd_ingest::{
    AudioIngest, AudioIngestConfig, CHUNK_SAMPLES, EventSink, IngestEvent, IngestState, Input,
    PcmChunk, SupervisorTiming, audio_command,
};

fn have_ffmpeg() -> bool {
    let ok = ffmpeg_sidecar::command::ffmpeg_is_installed();
    if !ok {
        eprintln!("ffmpeg not on PATH: skipping the audio lavfi test");
    }
    ok
}

fn rms_db(samples: &[i16]) -> f64 {
    let sum: f64 = samples
        .iter()
        .map(|&s| {
            let x = f64::from(s) / 32768.0;
            x * x
        })
        .sum();
    10.0 * (sum / samples.len() as f64).log10()
}

#[test]
fn sine_arrives_in_real_time_with_correct_level_and_stops_fast() {
    if !have_ffmpeg() {
        return;
    }
    let events: Arc<Mutex<Vec<IngestEvent>>> = Arc::default();
    let sink: EventSink = {
        let events = Arc::clone(&events);
        Arc::new(move |e| events.lock().unwrap().push(e))
    };
    let input = Input::lavfi("sine=frequency=1000:sample_rate=8000");
    let (tx, rx) = mpsc::sync_channel::<PcmChunk>(200);
    let ingest = AudioIngest::start(
        AudioIngestConfig {
            camera_id: "fake-1".into(),
            command: audio_command(Path::new("ffmpeg"), &input),
            timing: SupervisorTiming::default(),
        },
        tx,
        sink,
    )
    .unwrap();

    let started = Instant::now();
    let mut chunks = Vec::new();
    while started.elapsed() < Duration::from_secs(5) {
        if let Ok(c) = rx.recv_timeout(Duration::from_millis(200)) {
            chunks.push((Instant::now(), c));
        }
    }
    let t = Instant::now();
    ingest.stop();
    assert!(
        t.elapsed() < Duration::from_secs(1),
        "stop took {:?}",
        t.elapsed()
    );

    assert!(!chunks.is_empty(), "no chunks");
    assert!(chunks[0].1.discontinuity);
    assert!(chunks.iter().skip(1).all(|(_, c)| !c.discontinuity));
    assert!(chunks.iter().all(|(_, c)| c.samples.len() == CHUNK_SAMPLES));

    // Real rate: audio seconds received over the span first..last arrival (+-20 %).
    let first = chunks.first().unwrap().0;
    let last = chunks.last().unwrap().0;
    let span = last.duration_since(first).as_secs_f64();
    let audio = (chunks.len() - 1) as f64 * 0.1;
    assert!(span > 2.0, "span {span}");
    assert!((audio / span - 1.0).abs() < 0.2, "rate {}", audio / span);

    // Level: skip the first second (resampler start-up).
    let body: Vec<i16> = chunks
        .iter()
        .skip(10)
        .flat_map(|(_, c)| c.samples.iter().copied())
        .collect();
    // ffmpeg's sine source has amplitude 1/8.
    let expected = 20.0 * (0.125f64 / 2f64.sqrt()).log10();
    let got = rms_db(&body);
    assert!(
        (got - expected).abs() < 1.0,
        "rms {got} dB, expected {expected} dB"
    );

    // Timestamps are wall clock: contiguous 100 ms steps, ending near now.
    let ts: Vec<i64> = chunks.iter().map(|(_, c)| c.start_ms).collect();
    assert!(ts.windows(2).all(|w| w[1] > w[0]));
    assert!((now_ms() - ts.last().unwrap()).abs() < 15_000);

    let ev = events.lock().unwrap();
    let states: Vec<_> = ev.iter().map(|e| e.state).collect();
    assert_eq!(states.first(), Some(&IngestState::Starting));
    assert!(states.contains(&IngestState::Analysing));
    assert_eq!(states.last(), Some(&IngestState::Stopped));
}
