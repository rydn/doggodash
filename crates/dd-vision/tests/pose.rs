//! Pose keypoints: the fixture's synthetic images regenerate byte for byte, and (only when the
//! model is installed) `RTMPose` parity with the Python export.
//!
//! The parity test needs `models/rtmpose-m-ap10k.onnx` (or `DD_RTMPOSE_MODEL`) whose sha256
//! equals `tests/fixtures/rtmpose_reference.json`'s; it skips otherwise.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss
)]

use std::path::{Path, PathBuf};

use dd_vision::detector::{BBox, Rgb24Frame};
use dd_vision::embed::pose::SIMCC_BINS;
use dd_vision::embed::{
    FakePose, POSE_INPUT_LEN, POSE_KEYPOINTS, POSE_SIZE, PoseEstimator, RtmPose, RtmPoseConfig,
    decode_simcc, pose_crop,
};
use dd_vision::session::sha256_file;
use dd_vision::tiling::Resampler;
use sha2::{Digest, Sha256};

fn fixture() -> Option<serde_json::Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/rtmpose_reference.json");
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn model() -> Option<PathBuf> {
    let path = std::env::var_os("DD_RTMPOSE_MODEL").map_or_else(
        || Path::new(env!("CARGO_MANIFEST_DIR")).join("../../models/rtmpose-m-ap10k.onnx"),
        PathBuf::from,
    );
    path.is_file().then_some(path)
}

fn colour(v: &serde_json::Value) -> [u8; 3] {
    let c: Vec<u8> = v
        .as_array()
        .unwrap()
        .iter()
        .map(|c| u8::try_from(c.as_u64().unwrap()).unwrap())
        .collect();
    [c[0], c[1], c[2]]
}

/// One image of `tools/export-rtmpose/export.py`'s RECIPES: 256 x 256 rgb24 from integer maths.
fn recipe_image(recipe: &serde_json::Value) -> Vec<u8> {
    let side = i64::from(POSE_SIZE);
    let int = |key: &str| recipe[key].as_i64().unwrap();
    let kind = recipe["kind"].as_str().unwrap();
    let mut out = Vec::with_capacity(POSE_INPUT_LEN);
    for y in 0..side {
        for x in 0..side {
            let px = match kind {
                "gradient" => [x * 255 / 255, y * 255 / 255, (x + y) * 255 / 510].map(|v| v as u8),
                "checkerboard" => {
                    let cell = int("cell");
                    if (x / cell + y / cell) % 2 == 0 {
                        colour(&recipe["a"])
                    } else {
                        colour(&recipe["b"])
                    }
                }
                "rings" => {
                    let (dx, dy) = (x - int("cx"), y - int("cy"));
                    if ((dx * dx + dy * dy) / int("band")) % 2 == 0 {
                        colour(&recipe["a"])
                    } else {
                        colour(&recipe["b"])
                    }
                }
                "ellipses" => {
                    let mut c = colour(&recipe["background"]);
                    for e in recipe["ellipses"].as_array().unwrap() {
                        let g = |k: &str| e[k].as_i64().unwrap();
                        let (rx2, ry2) = (g("rx") * g("rx"), g("ry") * g("ry"));
                        let (dx, dy) = (x - g("cx"), y - g("cy"));
                        if dx * dx * ry2 + dy * dy * rx2 <= rx2 * ry2 {
                            c = colour(&e["color"]);
                        }
                    }
                    c
                }
                other => panic!("unknown recipe kind {other:?}"),
            };
            out.extend(px);
        }
    }
    out
}

fn floats(v: &serde_json::Value) -> Vec<f32> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_f64().unwrap() as f32)
        .collect()
}

#[test]
fn the_fixture_images_regenerate_byte_for_byte() {
    let Some(reference) = fixture() else {
        eprintln!("skipped: no rtmpose_reference.json");
        return;
    };
    let images = reference["images"].as_array().unwrap();
    assert_eq!(images.len(), 4);
    for image in images {
        let rgb = recipe_image(image);
        assert_eq!(rgb.len(), POSE_INPUT_LEN);
        let sha = format!("{:x}", Sha256::digest(&rgb));
        assert_eq!(
            sha,
            image["rgbSha256"].as_str().unwrap(),
            "{}",
            image["name"]
        );
    }
}

#[test]
fn the_fixture_decodes_its_own_keypoints() {
    // decode_simcc on rows built from the fixture's argmax and max gives its keypoints.
    let Some(reference) = fixture() else {
        eprintln!("skipped: no rtmpose_reference.json");
        return;
    };
    for image in reference["images"].as_array().unwrap() {
        let (ax, ay) = (
            floats(&image["simccXArgmax"]),
            floats(&image["simccYArgmax"]),
        );
        let (mx, my) = (floats(&image["simccXMax"]), floats(&image["simccYMax"]));
        let mut x = vec![-10.0f32; POSE_KEYPOINTS * SIMCC_BINS];
        let mut y = x.clone();
        for k in 0..POSE_KEYPOINTS {
            x[k * SIMCC_BINS + ax[k] as usize] = mx[k];
            y[k * SIMCC_BINS + ay[k] as usize] = my[k];
        }
        let kps = decode_simcc(&x, &y).unwrap();
        for (k, want) in image["keypoints"].as_array().unwrap().iter().enumerate() {
            let want = floats(want);
            for (a, b) in kps[k].iter().zip(&want) {
                assert!(
                    (a - b).abs() < 1e-6,
                    "{} kp {k}: {:?} vs {want:?}",
                    image["name"],
                    kps[k]
                );
            }
        }
    }
}

#[test]
fn rtmpose_matches_the_python_reference() {
    let Some(model) = model() else {
        eprintln!("skipped: no models/rtmpose-m-ap10k.onnx (set DD_RTMPOSE_MODEL)");
        return;
    };
    let Some(reference) = fixture() else {
        eprintln!("skipped: no rtmpose_reference.json");
        return;
    };
    let want_sha = reference["modelSha256"].as_str().unwrap();
    let sha = sha256_file(&model).unwrap();
    if !sha.eq_ignore_ascii_case(want_sha) {
        eprintln!(
            "skipped: {} is {sha}, the reference is for {want_sha}",
            model.display()
        );
        return;
    }
    let mut pose = RtmPose::load(&RtmPoseConfig::new(&model, &sha)).unwrap();
    assert_eq!(pose.info().name, "rtmpose-m-ap10k");
    let stride = reference["sampleStride"].as_u64().unwrap() as usize;
    for image in reference["images"].as_array().unwrap() {
        let name = image["name"].as_str().unwrap();
        let rgb = recipe_image(image);
        let (x, y) = pose.simcc(&rgb).unwrap();
        let mut max_abs = 0f32;
        for (out, key) in [(&x, "simccXSample"), (&y, "simccYSample")] {
            for (k, row) in image[key].as_array().unwrap().iter().enumerate() {
                for (i, want) in floats(row).iter().enumerate() {
                    let got = out[k * SIMCC_BINS + i * stride];
                    max_abs = max_abs.max((got - want).abs());
                }
            }
        }
        let kps = decode_simcc(&x, &y).unwrap();
        let mut argmax_moved = 0;
        for (k, want) in image["keypoints"].as_array().unwrap().iter().enumerate() {
            let want = floats(want);
            assert!(
                (kps[k][2] - want[2]).abs() <= 1e-3,
                "{name} kp {k} score {:?} vs {want:?}",
                kps[k]
            );
            // Near-tied bins may swap under float noise: allow a small move, count it.
            if (kps[k][0] - want[0]).abs() > f32::EPSILON
                || (kps[k][1] - want[1]).abs() > f32::EPSILON
            {
                argmax_moved += 1;
                assert!(
                    (kps[k][0] - want[0]).abs() <= 2.0 && (kps[k][1] - want[1]).abs() <= 2.0,
                    "{name} kp {k}: {:?} vs {want:?}",
                    kps[k]
                );
            }
        }
        eprintln!("{name}: max abs {max_abs:.2e}, {argmax_moved} keypoints moved");
        assert!(max_abs <= 1e-3, "{name}: max abs {max_abs}");
        assert!(argmax_moved <= 1, "{name}: {argmax_moved} keypoints moved");
    }
}

#[test]
fn a_crop_of_a_frame_round_trips_through_the_fake() {
    let (w, h) = (640u32, 360u32);
    let data = [200u8, 180, 160].repeat((w * h) as usize);
    let frame = Rgb24Frame::new(w, h, &data).unwrap();
    let mut out = vec![0u8; POSE_INPUT_LEN];
    let b = BBox::new(0.4, 0.4, 0.2, 0.2);
    let crop = pose_crop(&frame, b, &mut out, &mut Resampler::new()).unwrap();
    let kps = crop.keypoints_to_frame(&FakePose::new().estimate(&out).unwrap());
    for [x, y, s] in kps {
        // Inside the padded square around the box, scored.
        assert!(
            (0.3..=0.7).contains(&x) && (0.2..=0.8).contains(&y),
            "{x} {y}"
        );
        assert!(s > 0.5);
    }
}
