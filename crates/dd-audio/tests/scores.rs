//! `YamnetTagger` against the Python reference scores (`tests/fixtures/<name>.scores.json`,
//! written by `tools/audio-reference/score_fixtures.py` with onnxruntime).
//!
//! The model is not in git or CI. The tests that need it use `DD_YAMNET_MODEL`, or
//! `models/yamnet.onnx` when present, and only when its sha256 equals the fixtures'
//! `modelSha256`; otherwise they print why they skip and pass. `YAMNet` does not hear the
//! synthetic dog clips as dogs, so this compares values and top classes, not "is a bark".

use std::path::{Path, PathBuf};
use std::sync::Arc;

use dd_audio::dsp::{MelSpec, MelStream, Patch, Patcher};
use dd_audio::model::{EMBEDDING_DIM, HeadConfig, TagError, Tagger, YamnetConfig, YamnetTagger};
use dd_vision::session::Ep;
use sha2::{Digest, Sha256};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// The model and its sha256, or why the test skips.
fn model() -> Result<(PathBuf, String), String> {
    let path = match std::env::var_os("DD_YAMNET_MODEL") {
        Some(p) => PathBuf::from(p),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../../models/yamnet.onnx"),
    };
    let bytes = std::fs::read(&path).map_err(|e| {
        format!(
            "no YAMNet model at {} ({e}); set DD_YAMNET_MODEL or run tools/export-yamnet",
            path.display()
        )
    })?;
    let sha = sha256_hex(&bytes);
    let reference: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixtures().join("silence.scores.json")).unwrap())
            .unwrap();
    if reference["modelSha256"] != sha.as_str() {
        return Err(format!(
            "model sha256 {sha} is not the fixtures' {}",
            reference["modelSha256"]
        ));
    }
    Ok((path, sha))
}

fn load(path: &Path, sha: &str, head: Option<HeadConfig>) -> Result<YamnetTagger, TagError> {
    YamnetTagger::load(&YamnetConfig {
        path: path.to_owned(),
        sha256: sha.to_owned(),
        head,
        intra_threads: 1,
        ep: Ep::Cpu,
    })
}

fn patches(name: &str) -> Vec<Patch> {
    let bytes = std::fs::read(fixtures().join(format!("{name}.s16"))).unwrap();
    let samples: Vec<f32> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&b| f32::from(i16::from_le_bytes(b)) / 32768.0)
        .collect();
    let mut stream = MelStream::new(Arc::new(MelSpec::yamnet()));
    let mut patcher = Patcher::new();
    let mut frames = Vec::new();
    stream.push(&samples, &mut frames);
    frames.iter().filter_map(|f| patcher.push(f)).collect()
}

fn clip_names() -> Vec<String> {
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixtures().join("manifest.json")).unwrap()).unwrap();
    let mut names: Vec<String> = manifest["files"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    names.sort();
    names
}

#[test]
fn load_refuses_missing_wrong_or_broken_models() {
    let dir = tempfile::tempdir().unwrap();
    let missing = load(&dir.path().join("nope.onnx"), &"0".repeat(64), None);
    assert!(matches!(missing, Err(TagError::Model(_))));

    let garbage = dir.path().join("garbage.onnx");
    std::fs::write(&garbage, b"not an onnx model").unwrap();
    let wrong = load(&garbage, &"0".repeat(64), None).err().unwrap();
    assert!(wrong.to_string().contains("hash mismatch"), "{wrong}");
    // Right hash, but not a model: the session build fails, without a panic.
    let sha = sha256_hex(b"not an onnx model");
    assert!(matches!(
        load(&garbage, &sha, None),
        Err(TagError::Model(_))
    ));
}

#[test]
fn yamnet_matches_the_reference_scores() {
    let (path, sha) = match model() {
        Ok(m) => m,
        Err(why) => {
            eprintln!("skipping YAMNet parity: {why}");
            return;
        }
    };
    let mut tagger = load(&path, &sha, None).unwrap();
    assert_eq!(tagger.info().name, "yamnet");
    assert_eq!(tagger.info().sha256, sha);
    assert!(tagger.info().head.is_none());
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixtures().join("manifest.json")).unwrap()).unwrap();
    let tol = manifest["tolerances"]["scoresAbs"].as_f64().unwrap();

    let mut compared = 0;
    for name in clip_names() {
        let file = fixtures().join(format!("{name}.scores.json"));
        let Ok(bytes) = std::fs::read(&file) else {
            continue;
        };
        let reference: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let want = reference["patches"].as_array().unwrap();
        let ps = patches(&name);
        assert_eq!(ps.len(), want.len(), "{name}: patch count");
        let refs: Vec<&Patch> = ps.iter().collect();
        // More than one batch for the longer clips (MAX_BATCH = 8).
        let got = tagger.infer(&refs).unwrap();
        assert_eq!(got.len(), ps.len());
        for (i, (g, w)) in got.iter().zip(want).enumerate() {
            let value = |k: &str| w[k].as_f64().unwrap();
            for (kind, score) in [
                ("bark", g.kinds.bark),
                ("howl", g.kinds.howl),
                ("whine", g.kinds.whine),
                ("growl", g.kinds.growl),
                ("dog", g.kinds.dog),
            ] {
                assert!(
                    (f64::from(score) - value(kind)).abs() <= tol,
                    "{name} patch {i} {kind}: {score} vs {}",
                    value(kind)
                );
            }
            // Our top 3 must be among the reference top 5, with matching scores.
            let top5: Vec<(u64, f64)> = w["top5"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| (e[0].as_u64().unwrap(), e[1].as_f64().unwrap()))
                .collect();
            for (idx, score) in g.top {
                let hit = top5.iter().find(|(r, _)| *r == u64::from(idx));
                let Some((_, r)) = hit else {
                    panic!("{name} patch {i}: class {idx} ({score}) not in {top5:?}");
                };
                assert!(
                    (f64::from(score) - r).abs() <= tol,
                    "{name} patch {i} class {idx}"
                );
            }
            assert_eq!(g.embedding.as_ref().map(|e| e.len()), Some(EMBEDDING_DIM));
        }
        compared += 1;
    }
    assert!(compared >= 10, "only {compared} clips had reference scores");
}

#[test]
fn the_head_replaces_kind_scores_and_must_match_the_model() {
    let (path, sha) = match model() {
        Ok(m) => m,
        Err(why) => {
            eprintln!("skipping the head test: {why}");
            return;
        }
    };
    let dir = tempfile::tempdir().unwrap();
    let write_head = |embedding_sha: &str| {
        let zeros = vec!["0"; EMBEDDING_DIM].join(",");
        let json = format!(
            r#"{{"version":1,"embedding":"yamnet","embeddingSha256":"{embedding_sha}","kinds":["bark"],"weights":[[{zeros}]],"bias":[2.0],"suggestedThresholds":{{"bark":0.5}},"trainedOn":{{"clips":0,"date":"2026-12-04"}}}}"#
        );
        let file = dir
            .path()
            .join(format!("head-{}.json", &embedding_sha[..8]));
        std::fs::write(&file, &json).unwrap();
        HeadConfig {
            path: file,
            sha256: sha256_hex(json.as_bytes()),
        }
    };

    let mut plain = load(&path, &sha, None).unwrap();
    let mut headed = load(&path, &sha, Some(write_head(&sha))).unwrap();
    let info = headed.info().head.clone().unwrap();
    assert_eq!(info.version, 1);
    let ps = patches("bark_like");
    let refs: Vec<&Patch> = ps.iter().collect();
    let a = plain.infer(&refs).unwrap();
    let b = headed.infer(&refs).unwrap();
    let sigmoid_2 = 1.0 / (1.0 + (-2.0f32).exp());
    for (a, b) in a.iter().zip(&b) {
        assert!((b.kinds.bark - sigmoid_2).abs() < 1e-5);
        // Kinds the head does not list, and dog, stay from YAMNet.
        assert!((a.kinds.howl - b.kinds.howl).abs() < 1e-6);
        assert!((a.kinds.dog - b.kinds.dog).abs() < 1e-6);
        assert_eq!(a.top, b.top);
    }

    let other = load(&path, &sha, Some(write_head(&"1".repeat(64))));
    assert!(matches!(other, Err(TagError::Head(_))));
}
