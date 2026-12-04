//! Parity of the Rust log-mel front end with the Python reference fixtures
//! (`tools/audio-reference`). Skips with a message while the fixtures are absent.

use std::path::PathBuf;
use std::sync::Arc;

use dd_audio::dsp::{MelSpec, MelStream, OnsetDetector, Patcher, log_mel_batch};
use serde_json::Value;

const MEL_TOLERANCE: f32 = 2e-4;
const ONSET_CLIPS: [&str; 3] = ["bark_like", "bark_bout", "marker_bursts"];

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

struct Fixture {
    name: String,
    samples: Vec<f32>,
    log_mel: Vec<f32>,
    entry: Value,
}

fn load() -> Option<Vec<Fixture>> {
    let Ok(text) = std::fs::read_to_string(dir().join("manifest.json")) else {
        eprintln!("skip: tests/fixtures/manifest.json not present yet");
        return None;
    };
    let manifest: Value = serde_json::from_str(&text).expect("manifest.json parses");
    let files = manifest["files"]
        .as_object()
        .expect("manifest.files is an object");
    let mut out = Vec::new();
    for (name, entry) in files {
        let pcm = std::fs::read(dir().join(format!("{name}.s16"))).expect("fixture .s16");
        let samples = pcm
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| f32::from(i16::from_le_bytes(*b)) / 32768.0)
            .collect();
        let mel =
            std::fs::read(dir().join(format!("{name}.logmel.f32"))).expect("fixture .logmel.f32");
        let log_mel = mel
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes(*b))
            .collect();
        out.push(Fixture {
            name: name.clone(),
            samples,
            log_mel,
            entry: entry.clone(),
        });
    }
    assert!(!out.is_empty(), "manifest lists no fixtures");
    Some(out)
}

fn count(v: &Value) -> Option<usize> {
    v.as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .or_else(|| v.as_array().map(Vec::len))
}

#[test]
fn batch_matches_reference() {
    let Some(fixtures) = load() else { return };
    let spec = MelSpec::yamnet();
    for f in &fixtures {
        let frames = log_mel_batch(&spec, &f.samples);
        assert_eq!(
            frames.len() * 64,
            f.log_mel.len(),
            "{}: frame count",
            f.name
        );
        let worst = frames
            .iter()
            .flatten()
            .zip(&f.log_mel)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        eprintln!("{}: max abs error {worst:.3e}", f.name);
        assert!(worst <= MEL_TOLERANCE, "{}: max abs error {worst}", f.name);
    }
}

#[test]
fn stream_in_100ms_chunks_equals_batch() {
    let Some(fixtures) = load() else { return };
    let spec = Arc::new(MelSpec::yamnet());
    for f in &fixtures {
        let batch = log_mel_batch(&spec, &f.samples);
        let mut stream = MelStream::new(Arc::clone(&spec));
        let mut frames = Vec::new();
        for chunk in f.samples.chunks(1_600) {
            stream.push(chunk, &mut frames);
        }
        assert_eq!(frames.len(), batch.len(), "{}", f.name);
        for (a, b) in frames.iter().zip(&batch) {
            assert_eq!(&a.log_mel, b, "{}", f.name);
        }
    }
}

#[test]
fn patch_counts_and_onsets_match_manifest() {
    let Some(fixtures) = load() else { return };
    let spec = Arc::new(MelSpec::yamnet());
    for f in &fixtures {
        let mut stream = MelStream::new(Arc::clone(&spec));
        let mut frames = Vec::new();
        for chunk in f.samples.chunks(1_600) {
            stream.push(chunk, &mut frames);
        }
        let mut patcher = Patcher::new();
        let mut onsets = OnsetDetector::new();
        let mut emitted = 0usize;
        let mut seen_onsets = 0usize;
        for (i, fr) in frames.iter().enumerate() {
            if let Some(p) = patcher.push(fr) {
                assert_eq!(
                    p.first_frame,
                    (emitted * 48) as u64,
                    "{}: patch start",
                    f.name
                );
                emitted += 1;
            }
            assert_eq!(fr.index, i as u64);
            if onsets.push(fr) {
                seen_onsets += 1;
            }
        }
        if let Some(expected) = count(&f.entry["patches"]) {
            assert_eq!(emitted, expected, "{}: patches", f.name);
        }
        if ONSET_CLIPS.iter().any(|c| f.name.starts_with(c))
            && let Some(expected) = count(&f.entry["onsets"])
        {
            assert_eq!(seen_onsets, expected, "{}: onsets", f.name);
        }
    }
}
