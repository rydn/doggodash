//! Behaviour head: parity with the numpy reference (`tools/behaviour-head/head.py`) on the
//! seeded synthetic fixture `tests/fixtures/behaviour_reference.json`, and head validation.

use std::path::{Path, PathBuf};

use dd_vision::embed::behaviour::{
    BEHAVIOUR_FEATURE_DIM, BehaviourConfig, BehaviourHead, BehaviourInputs, WindowStep,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const FAKE: BehaviourInputs<'static> = BehaviourInputs {
    embedding: ("fake", "fake"),
    pose: Some(("fake", "fake")),
};

fn fixture() -> Value {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/behaviour_reference.json");
    serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("fixture json")
}

fn head_bytes(head: &Value) -> Vec<u8> {
    serde_json::to_vec(head).expect("head json")
}

fn load(head: &Value, inputs: BehaviourInputs<'_>) -> Result<BehaviourHead, String> {
    BehaviourHead::from_json(&head_bytes(head), "ab", inputs).map_err(|e| e.to_string())
}

/// Owned step data of a fixture window.
struct Steps {
    vectors: Vec<Vec<f32>>,
    poses: Vec<Option<Vec<[f32; 3]>>>,
    kinematics: Vec<Vec<f32>>,
}

fn f32s(v: &Value) -> Vec<f32> {
    #[allow(clippy::cast_possible_truncation)]
    v.as_array()
        .expect("array")
        .iter()
        .map(|x| x.as_f64().expect("number") as f32)
        .collect()
}

fn steps(window: &Value) -> Steps {
    let mut s = Steps {
        vectors: Vec::new(),
        poses: Vec::new(),
        kinematics: Vec::new(),
    };
    for step in window["steps"].as_array().expect("steps") {
        s.vectors.push(f32s(&step["vector"]));
        s.poses.push(step["pose"].as_array().map(|kps| {
            kps.iter()
                .map(|k| {
                    let k = f32s(k);
                    [k[0], k[1], k[2]]
                })
                .collect()
        }));
        s.kinematics.push(f32s(&step["kinematics"]));
    }
    s
}

impl Steps {
    fn borrow(&self) -> Vec<WindowStep<'_>> {
        (0..self.vectors.len())
            .map(|i| WindowStep {
                vector: &self.vectors[i],
                keypoints: self.poses[i].as_deref(),
                kinematics: &self.kinematics[i],
            })
            .collect()
    }
}

#[test]
fn scores_match_the_numpy_reference() {
    let fx = fixture();
    let tol = fx["tolerance"].as_f64().expect("tolerance");
    let head = load(&fx["head"], FAKE).expect("head loads");
    let info = head.info();
    assert_eq!(info.classes, ["eating", "digging", "toileting", "other"]);
    assert_eq!(info.window_steps, 6);
    assert!(info.uses_pose);
    let windows = fx["windows"].as_array().expect("windows");
    assert_eq!(windows.len(), 4);
    for window in windows {
        let name = window["name"].as_str().expect("name");
        let owned = steps(window);
        let score = head.score(&owned.borrow()).expect(name);
        for (key, got) in [("logits", &score.logits), ("probs", &score.probs)] {
            let want: Vec<f64> = window[key]
                .as_array()
                .expect(key)
                .iter()
                .map(|v| v.as_f64().expect("number"))
                .collect();
            assert_eq!(got.len(), want.len(), "{name} {key}");
            for (g, w) in got.iter().zip(&want) {
                assert!((g - w).abs() <= tol, "{name} {key}: {got:?} vs {want:?}");
            }
        }
        assert!((score.probs.iter().sum::<f64>() - 1.0).abs() < 1e-9);
    }
}

#[test]
fn wrong_step_counts_and_bad_steps_are_refused() {
    let fx = fixture();
    let head = load(&fx["head"], FAKE).expect("head loads");
    let owned = steps(&fx["windows"][0]);
    let all = owned.borrow();
    assert!(head.score(&all[..4]).is_err(), "too few steps");
    let mut seven = all.clone();
    seven.push(all[0]);
    assert!(head.score(&seven).is_err(), "too many steps");
    let short = [0.0f32; 10];
    let mut bad = all.clone();
    bad[2].vector = &short;
    assert!(head.score(&bad).is_err(), "short vector");
    let nan = vec![f32::NAN; 8];
    let mut bad = all.clone();
    bad[1].kinematics = &nan;
    assert!(head.score(&bad).is_err(), "non-finite kinematics");
    let kps = [[0.5f32, 0.5, 1.0]; 3];
    let mut bad = all;
    bad[0].keypoints = Some(&kps);
    assert!(head.score(&bad).is_err(), "wrong keypoint count");
}

#[test]
fn a_head_without_poses_ignores_keypoints() {
    let fx = fixture();
    let mut head = fx["head"].clone();
    head["pose"] = Value::Null;
    head["poseSha256"] = Value::Null;
    let head = load(
        &head,
        BehaviourInputs {
            embedding: ("fake", "fake"),
            pose: None,
        },
    )
    .expect("loads without a pose model");
    assert!(!head.info().uses_pose);
    let owned = steps(&fx["windows"][0]);
    let with_pose = head.score(&owned.borrow()).expect("scores");
    let without: Vec<WindowStep<'_>> = owned
        .borrow()
        .into_iter()
        .map(|s| WindowStep {
            keypoints: None,
            ..s
        })
        .collect();
    assert_eq!(head.score(&without).expect("scores"), with_pose);
}

#[test]
fn heads_for_other_models_or_shapes_are_refused() {
    let fx = fixture();
    let head = &fx["head"];
    let other_embedder = BehaviourInputs {
        embedding: ("dinov2-s", "00"),
        pose: FAKE.pose,
    };
    assert!(
        load(head, other_embedder)
            .unwrap_err()
            .contains("embeddings")
    );
    let no_pose = BehaviourInputs {
        embedding: FAKE.embedding,
        pose: None,
    };
    assert!(load(head, no_pose).unwrap_err().contains("no pose model"));
    let other_pose = BehaviourInputs {
        embedding: FAKE.embedding,
        pose: Some(("rtmpose-m-ap10k", "11")),
    };
    assert!(load(head, other_pose).unwrap_err().contains("pose model"));

    let broken = |edit: &dyn Fn(&mut Value)| {
        let mut h = head.clone();
        edit(&mut h);
        load(&h, FAKE).unwrap_err()
    };
    assert!(broken(&|h| h["version"] = json!(2)).contains("version"));
    assert!(broken(&|h| h["featureDim"] = json!(BEHAVIOUR_FEATURE_DIM + 1)).contains("featureDim"));
    assert!(broken(&|h| h["windowSteps"] = json!(0)).contains("windowSteps"));
    assert!(broken(&|h| h["classes"] = json!([])).contains("classes"));
    assert!(broken(&|h| h["gru"]["bIh"] = json!([0.0])).contains("gru.bIh"));
    assert!(
        broken(&|h| {
            h["gru"]["wHh"].as_array_mut().unwrap().pop();
        })
        .contains("gru.wHh")
    );
    assert!(broken(&|h| h["out"]["b"] = json!([0.0, 0.0])).contains("out.b"));
    assert!(broken(&|h| h["norm"]["std"][3] = json!(0.0)).contains("norm.std"));
    assert!(broken(&|h| h["norm"]["mean"][3] = Value::Null).contains("parsing"));
}

#[test]
fn load_checks_the_file_hash() {
    let fx = fixture();
    let bytes = head_bytes(&fx["head"]);
    let dir = tempfile::tempdir().expect("tempdir");
    let path: PathBuf = dir.path().join("behaviour-head.json");
    std::fs::write(&path, &bytes).expect("write");
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let head = BehaviourHead::load(
        &BehaviourConfig {
            path: path.clone(),
            sha256: sha.to_ascii_uppercase(),
        },
        FAKE,
    )
    .expect("loads");
    assert_eq!(head.info().sha256, sha);
    let err = BehaviourHead::load(
        &BehaviourConfig {
            path,
            sha256: "0".repeat(64),
        },
        FAKE,
    )
    .unwrap_err();
    assert!(err.to_string().contains("hash mismatch"));
}
