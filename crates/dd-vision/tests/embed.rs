//! Crop embeddings: letterbox geometry, lighting, the fake embedder, the posture head, the crop
//! JPEG and (only when the model is installed) `DINOv2` parity with the Python export.
//!
//! Synthetic frames only. The parity test needs `models/dinov2-s.onnx` (or `DD_DINOV2_MODEL`)
//! whose sha256 equals `tests/fixtures/dinov2_reference.json`'s; it skips otherwise.

// Synthetic pixel maths: every cast is to a clamped byte or a small index, and the colour
// conversions use their usual one-letter names.
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::many_single_char_names,
    clippy::float_cmp
)]

use std::path::{Path, PathBuf};

use dd_vision::detector::{BBox, EpActive, Rgb24Frame};
use dd_vision::embed::{
    self, Dinov2Config, Dinov2Embedder, EMBED_DIM, EMBED_INPUT_LEN, EMBED_SIZE, EmbedError,
    Embedder, EmbedderInfo, FakeEmbedder, IR_CHROMA_MAX, JPEG_QUALITY, Lighting, PAD_RGB,
    POSTURE_CLASSES, PostureConfig, PostureHead, cosine, encode_jpeg, letterbox, lighting,
    mean_chroma,
};
use dd_vision::preprocess::Preprocessor;
use dd_vision::session::{LoadError, sha256_file};
use dd_vision::tiling::Resampler;
use sha2::{Digest, Sha256};

const W: u32 = 640;
const H: u32 = 360;
const RED: [u8; 3] = [220, 30, 30];
const BG: [u8; 3] = [30, 90, 40];

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn models() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../models")
}

/// A `W` x `H` frame of `BG` with a filled `[x, y, w, h]` rectangle of `rgb`.
fn frame_with(rect: [u32; 4], rgb: [u8; 3]) -> Vec<u8> {
    let mut data = BG.repeat((W * H) as usize);
    let [rx, ry, rw, rh] = rect;
    for y in ry..ry + rh {
        for x in rx..rx + rw {
            data[((y * W + x) * 3) as usize..][..3].copy_from_slice(&rgb);
        }
    }
    data
}

fn px_box(rect: [u32; 4]) -> BBox {
    let [x, y, w, h] = rect.map(|v| v as f32);
    BBox::new(x / W as f32, y / H as f32, w / W as f32, h / H as f32)
}

fn pixel(out: &[u8], x: u32, y: u32) -> [u8; 3] {
    let i = ((y * EMBED_SIZE + x) * 3) as usize;
    [out[i], out[i + 1], out[i + 2]]
}

/// Letterboxes `rect` of a frame where it is filled with `RED`, without margin.
fn letterboxed(rect: [u32; 4]) -> (Vec<u8>, embed::CropGeom) {
    let data = frame_with(rect, RED);
    let frame = Rgb24Frame::new(W, H, &data).unwrap();
    let mut out = vec![0u8; EMBED_INPUT_LEN];
    let geom = letterbox(&frame, px_box(rect), 0.0, &mut out, &mut Resampler::new()).unwrap();
    (out, geom)
}

#[test]
fn tall_box_is_centred_with_grey_columns() {
    // 40 x 160 px: resized to 56 x 224, columns 84..140.
    let (out, geom) = letterboxed([100, 50, 40, 160]);
    assert_eq!((geom.px_w, geom.px_h, geom.touches_edge), (40, 160, false));
    for y in [0, 112, 223] {
        assert_eq!(pixel(&out, 0, y), PAD_RGB);
        assert_eq!(pixel(&out, 83, y), PAD_RGB);
        assert_eq!(pixel(&out, 84, y), RED);
        assert_eq!(pixel(&out, 139, y), RED);
        assert_eq!(pixel(&out, 140, y), PAD_RGB);
        assert_eq!(pixel(&out, 223, y), PAD_RGB);
    }
}

#[test]
fn wide_box_is_centred_with_grey_rows() {
    // 200 x 50 px: resized to 224 x 56, rows 84..140.
    let (out, geom) = letterboxed([300, 200, 200, 50]);
    assert_eq!((geom.px_w, geom.px_h), (200, 50));
    for x in [0, 112, 223] {
        assert_eq!(pixel(&out, x, 83), PAD_RGB);
        assert_eq!(pixel(&out, x, 84), RED);
        assert_eq!(pixel(&out, x, 139), RED);
        assert_eq!(pixel(&out, x, 140), PAD_RGB);
    }
}

#[test]
fn tiny_box_is_scaled_up() {
    // 4 x 6 px: 149 x 224, columns 37..186.
    let (out, geom) = letterboxed([10, 300, 4, 6]);
    assert_eq!((geom.px_w, geom.px_h), (4, 6));
    assert_eq!(pixel(&out, 112, 112), RED);
    assert_eq!(pixel(&out, 36, 112), PAD_RGB);
    assert_eq!(pixel(&out, 37, 112), RED);
    assert_eq!(pixel(&out, 185, 112), RED);
    assert_eq!(pixel(&out, 186, 112), PAD_RGB);
}

#[test]
fn margin_adds_context_around_the_box() {
    let rect = [200, 100, 100, 100];
    let data = frame_with(rect, RED);
    let frame = Rgb24Frame::new(W, H, &data).unwrap();
    let mut out = vec![0u8; EMBED_INPUT_LEN];
    // 10 % each side: 120 x 120 px, the box is the middle 100 px (rows / columns ~19..205).
    letterbox(&frame, px_box(rect), 0.1, &mut out, &mut Resampler::new()).unwrap();
    assert_eq!(pixel(&out, 2, 112), BG);
    assert_eq!(pixel(&out, 112, 2), BG);
    assert_eq!(pixel(&out, 112, 112), RED);
    assert_eq!(pixel(&out, 221, 221), BG);
}

#[test]
fn boxes_at_or_past_the_edge_are_clamped_and_flagged() {
    let data = frame_with([0, 0, 64, 120], RED);
    let frame = Rgb24Frame::new(W, H, &data).unwrap();
    let mut out = vec![0u8; EMBED_INPUT_LEN];
    let mut rs = Resampler::new();
    // Half of the box is left of the frame.
    let bbox = BBox::new(-64.0 / W as f32, 0.0, 128.0 / W as f32, 120.0 / H as f32);
    let geom = letterbox(&frame, bbox, 0.05, &mut out, &mut rs).unwrap();
    assert_eq!((geom.px_w, geom.px_h, geom.touches_edge), (64, 120, true));
    // A box fully inside, 2 px from the right edge (< 1 %).
    let near = BBox::new(0.5, 0.4, 0.497, 0.2);
    assert!(
        letterbox(&frame, near, 0.05, &mut out, &mut rs)
            .unwrap()
            .touches_edge
    );
    let inside = BBox::new(0.5, 0.4, 0.3, 0.2);
    assert!(
        !letterbox(&frame, inside, 0.05, &mut out, &mut rs)
            .unwrap()
            .touches_edge
    );
    // No pixels inside the frame, a degenerate box, a NaN box, a wrong output buffer.
    for bad in [
        BBox::new(1.2, 0.2, 0.1, 0.1),
        BBox::new(0.5, 0.5, 0.0, 0.0),
        BBox::new(f32::NAN, 0.5, 0.1, 0.1),
    ] {
        assert!(matches!(
            letterbox(&frame, bad, 0.0, &mut out, &mut rs),
            Err(EmbedError::EmptyCrop(_))
        ));
    }
    assert!(matches!(
        letterbox(&frame, inside, 0.0, &mut [0u8; 12], &mut rs),
        Err(EmbedError::Size { .. })
    ));
}

#[test]
fn padding_normalises_to_zero() {
    let pad = PAD_RGB.repeat(EMBED_INPUT_LEN / 3);
    let frame = Rgb24Frame::new(EMBED_SIZE, EMBED_SIZE, &pad).unwrap();
    let mut pre = Preprocessor::new(EMBED_SIZE, EMBED_SIZE);
    let max = pre
        .fill(&frame)
        .unwrap()
        .iter()
        .fold(0f32, |m, v| m.max(v.abs()));
    assert!(max < 0.01, "{max}");
}

/// xorshift64*, for deterministic noise.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    /// -n..=n
    fn jitter(&mut self, n: u8) -> i16 {
        (self.next() % (2 * u64::from(n) + 1)) as i16 - i16::from(n)
    }
}

fn add(v: u8, d: i16) -> u8 {
    (i16::from(v) + d).clamp(0, 255) as u8
}

#[test]
fn colour_frames_are_day_and_grey_frames_are_ir() {
    let mut rng = Rng(7);
    // A lawn with a red box: day.
    let day = frame_with([100, 100, 100, 100], RED);
    assert_eq!(
        lighting(&Rgb24Frame::new(W, H, &day).unwrap()),
        Lighting::Day
    );
    // Greyscale through video compression: equal channels give or take 2.
    let grey: Vec<u8> = (0..W * H)
        .flat_map(|i| {
            let y = (40 + (i % W) * 150 / W) as u8;
            [
                add(y, rng.jitter(2)),
                add(y, rng.jitter(2)),
                add(y, rng.jitter(2)),
            ]
        })
        .collect();
    let grey = Rgb24Frame::new(W, H, &grey).unwrap();
    assert!(mean_chroma(&grey) < 4.0, "{}", mean_chroma(&grey));
    assert_eq!(lighting(&grey), Lighting::Ir);
    // Desaturated but not grey (an overcast day): chroma about 12.
    let dull: Vec<u8> = (0..W * H)
        .flat_map(|_| {
            let y = 120u8;
            [add(y, 6 + rng.jitter(1)), y, add(y, -6 + rng.jitter(1))]
        })
        .collect();
    let dull = Rgb24Frame::new(W, H, &dull).unwrap();
    let chroma = mean_chroma(&dull);
    assert!((10.0..=14.0).contains(&chroma), "{chroma}");
    assert!(chroma > IR_CHROMA_MAX);
    assert_eq!(lighting(&dull), Lighting::Day);
}

/// A synthetic "dog" on a lawn: a textured brown ellipse with darker spots and a lighter head,
/// at (`cx`, `cy`), `rx` x `ry` px. Returns the frame and the dog's box.
fn dog_frame(cx: f32, cy: f32, rx: f32, ry: f32) -> (Vec<u8>, BBox) {
    let mut rng = Rng(42);
    let mut data = Vec::with_capacity((W * H * 3) as usize);
    for y in 0..H {
        for x in 0..W {
            let (dx, dy) = ((x as f32 - cx) / rx, (y as f32 - cy) / ry);
            let body = dx * dx + dy * dy <= 1.0;
            let head = {
                let (hx, hy) = (
                    (x as f32 - (cx + rx * 0.9)) / (ry * 0.6),
                    (y as f32 - (cy - ry * 0.7)) / (ry * 0.6),
                );
                hx * hx + hy * hy <= 1.0
            };
            let px = if head {
                [205, 160, 110]
            } else if body {
                let spot = ((x / 9) + (y / 7)) % 5 == 0;
                let shade = (dy * 30.0) as i16;
                if spot {
                    [90, 55, 30].map(|v| add(v, shade))
                } else {
                    [160, 105, 60].map(|v| add(v, shade))
                }
            } else {
                [60, 120, 50]
            };
            data.extend(px.map(|v| add(v, rng.jitter(4))));
        }
    }
    let x0 = cx - rx;
    let y0 = cy - ry * 1.3;
    let x1 = cx + rx * 0.9 + ry * 0.6;
    let y1 = cy + ry;
    (
        data,
        BBox::new(
            x0 / W as f32,
            y0 / H as f32,
            (x1 - x0) / W as f32,
            (y1 - y0) / H as f32,
        ),
    )
}

/// HSV round trip with the hue rotated by `deg`, saturation scaled by `sat` and `bright`
/// (0..255) added to the value: roughly the fake camera's `hue=h=200:s=0.6,eq=brightness=-0.25`.
fn recolour(p: [u8; 3], deg: f32, sat: f32, bright: f32) -> [u8; 3] {
    let [r, g, b] = p.map(|v| f32::from(v) / 255.0);
    let (hi, lo) = (r.max(g).max(b), r.min(g).min(b));
    let c = hi - lo;
    let mut h = if c == 0.0 {
        0.0
    } else if hi == r {
        ((g - b) / c).rem_euclid(6.0)
    } else if hi == g {
        (b - r) / c + 2.0
    } else {
        (r - g) / c + 4.0
    } * 60.0;
    h = (h + deg).rem_euclid(360.0);
    let s = if hi == 0.0 { 0.0 } else { c / hi * sat };
    let v = (hi + bright / 255.0).clamp(0.0, 1.0);
    let c = v * s;
    let x = c * (1.0 - ((h / 60.0).rem_euclid(2.0) - 1.0).abs());
    let (r, g, b) = match (h / 60.0) as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = v - c;
    [r, g, b].map(|ch| ((ch + m) * 255.0).round().clamp(0.0, 255.0) as u8)
}

/// Mirrors a frame horizontally and recolours the pixels of `bbox` (dog B of the scene).
fn dog_b(data: &[u8], bbox: BBox) -> (Vec<u8>, BBox) {
    let mut out = vec![0u8; data.len()];
    for y in 0..H as usize {
        for x in 0..W as usize {
            let src = (y * W as usize + (W as usize - 1 - x)) * 3;
            let p = [data[src], data[src + 1], data[src + 2]];
            out[(y * W as usize + x) * 3..][..3].copy_from_slice(&recolour(p, 200.0, 0.6, -64.0));
        }
    }
    let mirrored = BBox::new(1.0 - bbox.x1(), bbox.y, bbox.w, bbox.h);
    (out, mirrored)
}

fn embed_crop(e: &mut dyn Embedder, data: &[u8], bbox: BBox) -> Vec<f32> {
    let frame = Rgb24Frame::new(W, H, data).unwrap();
    let mut crop = vec![0u8; EMBED_INPUT_LEN];
    letterbox(&frame, bbox, 0.05, &mut crop, &mut Resampler::new()).unwrap();
    e.embed(&crop).unwrap()
}

#[test]
fn fake_embedder_is_deterministic_and_normalised() {
    let (data, bbox) = dog_frame(300.0, 200.0, 70.0, 45.0);
    let mut e = FakeEmbedder::new();
    let a = embed_crop(&mut e, &data, bbox);
    let b = embed_crop(&mut e, &data, bbox);
    assert_eq!(a, b);
    assert_eq!(a.len(), EMBED_DIM);
    let norm: f32 = a.iter().map(|v| v * v).sum::<f32>().sqrt();
    assert!((norm - 1.0).abs() < 1e-5);
    assert_eq!(e.embedded(), 2);
    assert_eq!(
        e.info(),
        EmbedderInfo {
            name: "fake".into(),
            sha256: "fake".into(),
            dim: EMBED_DIM,
            ep: EpActive::Cpu,
            ep_error: None,
        }
    );
    assert!(matches!(e.embed(&[0; 9]), Err(EmbedError::Size { .. })));
}

#[test]
fn fake_embedder_separates_the_two_dogs_and_keeps_one_dog_together() {
    let mut e = FakeEmbedder::new();
    let (a_data, a_box) = dog_frame(300.0, 200.0, 70.0, 45.0);
    let a = embed_crop(&mut e, &a_data, a_box);
    // The same dog elsewhere, a little smaller, with a slightly loose box.
    let (near_data, near_box) = dog_frame(420.0, 150.0, 60.0, 39.0);
    let loose = BBox::new(
        near_box.x - 0.01,
        near_box.y,
        near_box.w + 0.02,
        near_box.h + 0.01,
    );
    let near = embed_crop(&mut e, &near_data, loose);
    let (b_data, b_box) = dog_b(&a_data, a_box);
    let b = embed_crop(&mut e, &b_data, b_box);
    let same = cosine(&a, &near);
    let other = cosine(&a, &b);
    assert!(same > 0.97, "same dog: {same}");
    assert!(1.0 - other > 0.15, "two dogs: {other}");
}

#[test]
fn fake_embedder_ir_crops_have_no_hue() {
    use dd_vision::embed::fake::{HUE_BINS, SLOT_HUE};
    let mut e = FakeEmbedder::new();
    let (data, bbox) = dog_frame(300.0, 200.0, 70.0, 45.0);
    let grey: Vec<u8> = data
        .as_chunks::<3>()
        .0
        .iter()
        .flat_map(|&[r, g, b]| {
            let y = ((299 * u32::from(r) + 587 * u32::from(g) + 114 * u32::from(b)) / 1000) as u8;
            [y, y, y]
        })
        .collect();
    let day = embed_crop(&mut e, &data, bbox);
    let ir = embed_crop(&mut e, &grey, bbox);
    assert!(day[SLOT_HUE..SLOT_HUE + HUE_BINS].iter().sum::<f32>() > 0.3);
    assert!(ir[SLOT_HUE..SLOT_HUE + HUE_BINS].iter().all(|&v| v == 0.0));
    assert!(cosine(&day, &ir) < 0.9, "{}", cosine(&day, &ir));
}

#[test]
fn crop_jpeg_decodes_to_the_crop() {
    let (crop, _) = letterboxed([100, 50, 40, 160]);
    let jpeg = encode_jpeg(&crop, JPEG_QUALITY).unwrap();
    assert_eq!(&jpeg[..2], &[0xff, 0xd8]);
    assert!(jpeg.len() < 20_000, "{}", jpeg.len());
    let img = image::load_from_memory(&jpeg).unwrap().to_rgb8();
    assert_eq!(img.dimensions(), (EMBED_SIZE, EMBED_SIZE));
    let centre = img.get_pixel(112, 112).0;
    let corner = img.get_pixel(5, 5).0;
    for c in 0..3 {
        assert!(centre[c].abs_diff(RED[c]) <= 12, "{centre:?}");
        assert!(corner[c].abs_diff(PAD_RGB[c]) <= 6, "{corner:?}");
    }
    assert!(matches!(
        encode_jpeg(&[0; 3], JPEG_QUALITY),
        Err(EmbedError::Size { .. })
    ));
}

// ---------------------------------------------------------------- posture head

const HEAD_FIXTURE: &str = "posture_head_synthetic.json";
/// The slot each synthetic posture row looks at (unused by the fake embedder's features).
const HEAD_SLOT: usize = 100;

/// The synthetic posture head committed as a fixture: for the fake embedder, row `k` weights
/// slot `HEAD_SLOT + k` by 8, bias 0 (no user data, no training).
fn synthetic_head_json() -> String {
    let rows: Vec<String> = (0..POSTURE_CLASSES.len())
        .map(|k| {
            let row: Vec<&str> = (0..EMBED_DIM)
                .map(|i| if i == HEAD_SLOT + k { "8.0" } else { "0.0" })
                .collect();
            format!("[{}]", row.join(","))
        })
        .collect();
    format!(
        "{{\"version\":1,\"embedding\":\"fake\",\"embeddingSha256\":\"fake\",\"classes\":[{}],\"weights\":[{}],\"bias\":[0.0,0.0,0.0,0.0],\"trainedOn\":{{\"crops\":0,\"date\":\"synthetic\"}}}}\n",
        POSTURE_CLASSES.map(|c| format!("\"{c}\"")).join(","),
        rows.join(",")
    )
}

fn fake_info() -> EmbedderInfo {
    FakeEmbedder::new().info()
}

#[test]
fn posture_fixture_is_the_generated_one() {
    let path = fixtures().join(HEAD_FIXTURE);
    if std::env::var_os("DD_REGEN_FIXTURES").is_some() {
        std::fs::write(&path, synthetic_head_json()).unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        synthetic_head_json(),
        "regenerate with DD_REGEN_FIXTURES=1"
    );
}

#[test]
fn posture_head_predicts_a_softmax() {
    let path = fixtures().join(HEAD_FIXTURE);
    let config = PostureConfig {
        sha256: sha256_file(&path).unwrap().to_ascii_uppercase(),
        path,
    };
    let head = PostureHead::load(&config, &fake_info()).unwrap();
    assert_eq!(head.info().version, 1);
    assert_eq!(head.info().sha256, config.sha256.to_ascii_lowercase());
    for k in 0..4 {
        let mut e = vec![0f32; EMBED_DIM];
        e[HEAD_SLOT + k] = 1.0;
        let p = head.predict(&e);
        assert!((p.iter().sum::<f32>() - 1.0).abs() < 1e-5);
        let best = (0..4).max_by(|&a, &b| p[a].total_cmp(&p[b])).unwrap();
        assert_eq!(best, k, "{p:?}");
        assert!(p[k] > 0.99);
    }
    // Nothing in its slots: uniform.
    let p = head.predict(&[0.0; EMBED_DIM]);
    assert!(p.iter().all(|&v| (v - 0.25).abs() < 1e-6));
    // A real fake embedding still gives a distribution.
    let (data, bbox) = dog_frame(300.0, 200.0, 70.0, 45.0);
    let p = head.predict(&embed_crop(&mut FakeEmbedder::new(), &data, bbox));
    assert!((p.iter().sum::<f32>() - 1.0).abs() < 1e-5);
}

#[test]
fn posture_head_is_refused_for_another_model_or_file() {
    let path = fixtures().join(HEAD_FIXTURE);
    let sha = sha256_file(&path).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    // Wrong file hash.
    let wrong = PostureConfig {
        path: path.clone(),
        sha256: "00".repeat(32),
    };
    let err = PostureHead::load(&wrong, &fake_info()).unwrap_err();
    assert!(err.to_string().contains("hash mismatch"), "{err}");
    // Trained on the fake embedder, loaded next to DINOv2.
    let dinov2 = EmbedderInfo {
        name: "dinov2-s".into(),
        sha256: "ab".repeat(32),
        dim: EMBED_DIM,
        ep: EpActive::Cpu,
        ep_error: None,
    };
    let err = PostureHead::from_json(&bytes, &sha, &dinov2).unwrap_err();
    assert!(err.to_string().contains("trained on fake"), "{err}");
    // Another embedding size.
    let small = EmbedderInfo {
        dim: 128,
        ..fake_info()
    };
    assert!(PostureHead::from_json(&bytes, &sha, &small).is_err());
    // Other versions, classes, shapes and values.
    let text = String::from_utf8(bytes).unwrap();
    for (from, to) in [
        ("\"version\":1", "\"version\":2"),
        ("\"lying\",\"sitting\"", "\"sitting\",\"lying\""),
        ("\"bias\":[0.0,0.0,0.0,0.0]", "\"bias\":[0.0,0.0,0.0]"),
        ("\"bias\":[0.0,", "\"bias\":[1e999,"),
        ("\"weights\":[[", "\"weights\":[[0.0,"),
    ] {
        assert!(text.contains(from), "{from}");
        let bad = text.replacen(from, to, 1);
        assert!(
            PostureHead::from_json(bad.as_bytes(), &sha, &fake_info()).is_err(),
            "{from} -> {to}"
        );
    }
    assert!(PostureHead::from_json(b"{}", &sha, &fake_info()).is_err());
    // The trainer's extra `trainedOn` fields (and unknown top-level ones) are fine.
    let richer = text.replacen(
        "\"trainedOn\":{",
        "\"note\":\"x\",\"trainedOn\":{\"perClass\":{\"lying\":3},\"trainCrops\":9,\"valCrops\":3,\"l2\":0.01,\"valAccuracy\":0.9,\"valConfusion\":[[1,0],[0,1]],",
        1,
    );
    assert_ne!(richer, text);
    assert!(PostureHead::from_json(richer.as_bytes(), &sha, &fake_info()).is_ok());
}

// ---------------------------------------------------------------- DINOv2 (model needed)

/// The installed model, if any.
fn dinov2_model() -> Option<PathBuf> {
    let path = std::env::var_os("DD_DINOV2_MODEL")
        .map_or_else(|| models().join("dinov2-s.onnx"), PathBuf::from);
    path.is_file().then_some(path)
}

/// One synthetic image of the parity fixture (`tools/export-dinov2/export.py`): `kind` and its
/// parameters, 224 x 224 rgb24 from integer maths only, so Python and Rust make the same bytes.
fn recipe_image(recipe: &serde_json::Value) -> Vec<u8> {
    let side = u64::from(EMBED_SIZE);
    let colour = |key: &str| -> [u8; 3] {
        let v: Vec<u8> = recipe[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| u8::try_from(c.as_u64().unwrap()).unwrap())
            .collect();
        [v[0], v[1], v[2]]
    };
    let kind = recipe["kind"].as_str().unwrap();
    let mut out = Vec::with_capacity(EMBED_INPUT_LEN);
    for y in 0..side {
        for x in 0..side {
            let px = match kind {
                "gradient" => [
                    x * 255 / (side - 1),
                    y * 255 / (side - 1),
                    (x + y) * 255 / (2 * (side - 1)),
                ]
                .map(|v| v as u8),
                "checkerboard" => {
                    let cell = recipe["cell"].as_u64().unwrap();
                    if ((x / cell) + (y / cell)).is_multiple_of(2) {
                        colour("a")
                    } else {
                        colour("b")
                    }
                }
                "rings" => {
                    let (cx, cy) = (
                        recipe["cx"].as_i64().unwrap(),
                        recipe["cy"].as_i64().unwrap(),
                    );
                    let band = recipe["band"].as_i64().unwrap();
                    let (dx, dy) = (x as i64 - cx, y as i64 - cy);
                    if ((dx * dx + dy * dy) / band) % 2 == 0 {
                        colour("a")
                    } else {
                        colour("b")
                    }
                }
                other => panic!("unknown recipe kind {other:?}"),
            };
            out.extend(px);
        }
    }
    out
}

#[test]
fn recipes_are_deterministic() {
    let g = recipe_image(&serde_json::json!({"kind": "gradient"}));
    assert_eq!(g.len(), EMBED_INPUT_LEN);
    assert_eq!(&g[..3], &[0, 0, 0]);
    assert_eq!(&g[EMBED_INPUT_LEN - 3..], &[255, 255, 255]);
    let c = recipe_image(
        &serde_json::json!({"kind": "checkerboard", "cell": 28, "a": [1, 2, 3], "b": [4, 5, 6]}),
    );
    assert_eq!(&c[..3], &[1, 2, 3]);
    assert_eq!(&c[28 * 3..28 * 3 + 3], &[4, 5, 6]);
    let r = recipe_image(&serde_json::json!(
        {"kind": "rings", "cx": 0, "cy": 0, "band": 4, "a": [1, 1, 1], "b": [2, 2, 2]}
    ));
    // d2 = 0, 1, 4: a, a, b.
    assert_eq!(&r[..9], &[1, 1, 1, 1, 1, 1, 2, 2, 2]);
    // The fixture's images, when it exists, regenerate byte for byte.
    if let Ok(text) = std::fs::read_to_string(fixtures().join("dinov2_reference.json")) {
        let reference: serde_json::Value = serde_json::from_str(&text).unwrap();
        for image in reference["images"].as_array().unwrap() {
            let rgb_sha = format!("{:x}", Sha256::digest(recipe_image(image)));
            assert_eq!(rgb_sha, image["rgbSha256"].as_str().unwrap(), "{image}");
        }
    }
}

#[test]
fn dinov2_matches_the_python_reference() {
    let Some(model) = dinov2_model() else {
        eprintln!("skipped: no models/dinov2-s.onnx (set DD_DINOV2_MODEL)");
        return;
    };
    let fixture = fixtures().join("dinov2_reference.json");
    let Ok(text) = std::fs::read_to_string(&fixture) else {
        eprintln!("skipped: no {}", fixture.display());
        return;
    };
    let reference: serde_json::Value = serde_json::from_str(&text).unwrap();
    let want_sha = reference["modelSha256"].as_str().unwrap();
    let sha = sha256_file(&model).unwrap();
    if !sha.eq_ignore_ascii_case(want_sha) {
        eprintln!(
            "skipped: {} is {sha}, the reference is for {want_sha}",
            model.display()
        );
        return;
    }
    let mut e = Dinov2Embedder::load(&Dinov2Config::new(&model, &sha)).unwrap();
    assert_eq!(e.info().name, "dinov2-s");
    assert_eq!(e.info().sha256, sha);
    let images = reference["images"].as_array().unwrap();
    let embeddings = reference["embeddings"].as_array().unwrap();
    assert_eq!(images.len(), embeddings.len());
    assert_eq!(images.len(), 3);
    for (image, want) in images.iter().zip(embeddings) {
        let name = image["name"].as_str().unwrap();
        let want: Vec<f32> = want
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap() as f32)
            .collect();
        let rgb = recipe_image(image);
        let rgb_sha = format!("{:x}", Sha256::digest(&rgb));
        assert_eq!(
            rgb_sha,
            image["rgbSha256"].as_str().unwrap(),
            "{name}: image bytes"
        );
        let got = e.embed(&rgb).unwrap();
        let cos = cosine(&got, &want);
        let max_abs = got
            .iter()
            .zip(&want)
            .fold(0f32, |m, (a, b)| m.max((a - b).abs()));
        eprintln!("{name}: cosine {cos:.6}, max abs {max_abs:.2e}");
        assert!(cos >= 0.9999, "{name}: cosine {cos}");
        assert!(max_abs <= 1e-3, "{name}: max abs {max_abs}");
    }
}

#[test]
fn dinov2_embeds_crops_when_installed() {
    let Some(model) = dinov2_model() else {
        eprintln!("skipped: no models/dinov2-s.onnx (set DD_DINOV2_MODEL)");
        return;
    };
    let sha = sha256_file(&model).unwrap();
    let mut e = Dinov2Embedder::load(&Dinov2Config::new(&model, &sha)).unwrap();
    assert_eq!(e.info().ep, EpActive::Cpu);
    let (data, bbox) = dog_frame(300.0, 200.0, 70.0, 45.0);
    let a = embed_crop(&mut e, &data, bbox);
    assert_eq!(a, embed_crop(&mut e, &data, bbox));
    assert_eq!(a.len(), EMBED_DIM);
    let norm: f32 = a.iter().map(|v| v * v).sum::<f32>().sqrt();
    assert!((norm - 1.0).abs() < 1e-4);
    assert!(matches!(e.embed(&[0; 3]), Err(EmbedError::Size { .. })));
}

#[test]
fn a_model_with_another_contract_is_refused() {
    // RF-DETR N takes 384 x 384 and has no `embedding` output.
    let model = models().join("rfdetr-n.onnx");
    if !model.is_file() {
        eprintln!("skipped: no {}", model.display());
        return;
    }
    let sha = sha256_file(&model).unwrap();
    let err = Dinov2Embedder::load(&Dinov2Config::new(&model, &sha)).unwrap_err();
    assert!(matches!(err, LoadError::Contract(_)), "{err}");
}
