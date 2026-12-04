//! Small-object tiling (phase 2b): tile layout, box mapping, tile merging, crop planning and the
//! crop resize, plus an end-to-end pass with the colour-blob fake detector (no model).

use dd_vision::classes::ObjectClass;
use dd_vision::detector::{BBox, Detection, Detector, Rgb24Frame};
use dd_vision::fake::FakeDetector;
use dd_vision::tiling::{
    CropConfig, CropPlanner, MAIN_CANVAS, MergeConfig, Rect, Resampler, TileGrid, TilingError,
    crop_resize_rgb24, map_detection, merge_tiles,
};

const DOG: ObjectClass = ObjectClass::Dog;
const MAGENTA: [u8; 3] = [255, 0, 255];

fn r(x: u32, y: u32, w: u32, h: u32) -> Rect {
    Rect::new(x, y, w, h)
}

/// Full-frame box from corners.
fn corners(x0: f32, y0: f32, x1: f32, y1: f32) -> BBox {
    BBox::from_corners(x0, y0, x1, y1)
}

#[track_caller]
fn assert_box_close(got: BBox, want: BBox, tol: f32) {
    let diff = got
        .to_array()
        .iter()
        .zip(want.to_array())
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f32::max);
    assert!(diff <= tol, "got {got:?}, want {want:?} (off by {diff})");
}

/// What each tile's detector reports for objects at these full-frame boxes: the part inside the
/// tile, normalised to the tile, like the real detector's clamped boxes.
fn seen_by_tiles(grid: &TileGrid, objects: &[(ObjectClass, f32, BBox)]) -> Vec<Vec<Detection>> {
    grid.tiles()
        .iter()
        .map(|t| {
            objects
                .iter()
                .filter_map(|&(class, score, b)| {
                    let seen = t.unmap_box(b, grid.canvas()).clamped();
                    (seen.area() > 0.0).then(|| Detection::new(class, score, seen))
                })
                .collect()
        })
        .collect()
}

fn merge(objects: &[(ObjectClass, f32, BBox)]) -> Vec<Detection> {
    let grid = TileGrid::main();
    merge_tiles(
        &grid,
        &seen_by_tiles(&grid, objects),
        &MergeConfig::default(),
    )
}

/// `offline-detect.py`'s `tiles()` as (tw, th, x, y), row-major.
fn tiles(width: u32, height: u32, grid: u32, overlap: f64) -> Vec<(u32, u32, u32, u32)> {
    TileGrid::new((width, height), grid, overlap)
        .tiles()
        .iter()
        .map(|t| (t.w, t.h, t.x, t.y))
        .collect()
}

#[test]
fn tile_rects_match_the_offline_detect_formula() {
    let grid = TileGrid::main();
    assert_eq!(grid.canvas(), MAIN_CANVAS);
    assert_eq!(grid.grid(), 2);
    assert_eq!(
        grid.tiles(),
        [
            r(0, 0, 704, 396),
            r(576, 0, 704, 396),
            r(0, 324, 704, 396),
            r(576, 324, 704, 396)
        ]
    );
    // Printed by offline-detect.py's tiles() for these arguments.
    assert_eq!(
        tiles(1920, 1080, 2, 0.1),
        [
            (1056, 594, 0, 0),
            (1056, 594, 864, 0),
            (1056, 594, 0, 486),
            (1056, 594, 864, 486)
        ]
    );
    assert_eq!(
        tiles(2304, 1296, 2, 0.1),
        [
            (1266, 712, 0, 0),
            (1266, 712, 1038, 0),
            (1266, 712, 0, 584),
            (1266, 712, 1038, 584)
        ]
    );
    assert_eq!(
        tiles(1000, 562, 3, 0.25),
        [
            (416, 234, 0, 0),
            (416, 234, 292, 0),
            (416, 234, 584, 0),
            (416, 234, 0, 164),
            (416, 234, 292, 164),
            (416, 234, 584, 164),
            (416, 234, 0, 328),
            (416, 234, 292, 328),
            (416, 234, 584, 328)
        ]
    );
    // One tile is the whole canvas.
    assert_eq!(tiles(100, 60, 1, 0.1), [(100, 60, 0, 0)]);
}

#[test]
fn tile_boxes_map_to_the_full_frame_and_back() {
    let grid = TileGrid::main();
    let canvas = grid.canvas();
    let br = grid.tiles()[3];
    let mapped = br.map_box(BBox::new(0.5, 0.5, 0.25, 0.25), canvas);
    assert_box_close(
        mapped,
        BBox::new(928.0 / 1280.0, 522.0 / 720.0, 176.0 / 1280.0, 99.0 / 720.0),
        1e-6,
    );
    assert_box_close(
        grid.tiles()[1].to_bbox(canvas),
        BBox::new(0.45, 0.0, 0.55, 0.55),
        1e-6,
    );
    for &tile in grid.tiles() {
        for b in [
            BBox::new(0.0, 0.0, 1.0, 1.0),
            BBox::new(0.1, 0.7, 0.2, 0.05),
            BBox::new(0.93, 0.01, 0.07, 0.4),
        ] {
            let full = tile.map_box(b, canvas);
            assert!(full.x >= 0.0 && full.x1() <= 1.0 + 1e-6, "{full:?}");
            assert_box_close(tile.unmap_box(full, canvas), b, 1e-5);
        }
    }
    let d = Detection::new(ObjectClass::Cat, 0.7, BBox::new(0.5, 0.5, 0.25, 0.25));
    let m = map_detection(&d, br, canvas);
    assert_eq!((m.class, m.score), (ObjectClass::Cat, 0.7));
    assert_eq!(m.bbox, mapped);
}

#[test]
fn a_duplicate_in_the_overlap_is_one_box() {
    // Inside the vertical seam's overlap (x 576..704 px): both top tiles see all of it.
    let object = corners(0.46, 0.10, 0.54, 0.20);
    let grid = TileGrid::main();
    let mut per_tile = seen_by_tiles(&grid, &[(DOG, 0.8, object)]);
    assert_eq!(per_tile.iter().map(Vec::len).sum::<usize>(), 2);
    // The second tile's box is a little off and scores lower.
    per_tile[1][0].score = 0.7;
    per_tile[1][0].bbox.x += 0.01;
    let merged = merge_tiles(&grid, &per_tile, &MergeConfig::default());
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert!((merged[0].score - 0.8).abs() < 1e-6);
    assert_box_close(merged[0].bbox, object, 1e-5);

    // In the centre, where all four tiles overlap.
    let centre = corners(0.46, 0.46, 0.54, 0.54);
    let merged = merge(&[(DOG, 0.8, centre)]);
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert_box_close(merged[0].bbox, centre, 1e-5);
}

#[test]
fn a_box_cut_by_the_vertical_seam_is_joined() {
    // Wider than the overlap: the left tile cuts it at x 704 px, the right one at 576 px.
    for object in [
        corners(0.40, 0.10, 0.62, 0.22),
        // Its two halves overlap by IoU 0.625: joined, not suppressed by NMS.
        corners(0.42, 0.10, 0.58, 0.22),
    ] {
        let grid = TileGrid::main();
        let mut per_tile = seen_by_tiles(&grid, &[(DOG, 0.6, object)]);
        per_tile[1][0].score = 0.9;
        let merged = merge_tiles(&grid, &per_tile, &MergeConfig::default());
        assert_eq!(merged.len(), 1, "{merged:?}");
        assert_box_close(merged[0].bbox, object, 0.01);
        assert!((merged[0].score - 0.9).abs() < 1e-6, "the higher score");
    }
    // The horizontal seam joins the same way.
    let object = corners(0.10, 0.40, 0.20, 0.60);
    let merged = merge(&[(DOG, 0.8, object)]);
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert_box_close(merged[0].bbox, object, 0.01);
}

#[test]
fn a_box_cut_into_four_at_the_centre_is_one_box() {
    let object = corners(0.42, 0.40, 0.58, 0.60);
    let grid = TileGrid::main();
    let per_tile = seen_by_tiles(&grid, &[(DOG, 0.8, object)]);
    assert!(
        per_tile.iter().all(|d| d.len() == 1),
        "every tile sees a corner"
    );
    let merged = merge_tiles(&grid, &per_tile, &MergeConfig::default());
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert_box_close(merged[0].bbox, object, 0.01);
}

#[test]
fn seam_join_needs_the_same_class_and_overlap_along_the_seam() {
    // Two different animals cut on both sides of the seam stay apart.
    let grid = TileGrid::main();
    let mut per_tile = seen_by_tiles(&grid, &[(DOG, 0.8, corners(0.40, 0.10, 0.62, 0.22))]);
    per_tile[1][0].class = ObjectClass::Cat;
    // IoU of the halves is under 0.5 here, so NMS keeps both.
    let merged = merge_tiles(&grid, &per_tile, &MergeConfig::default());
    assert_eq!(merged.len(), 2, "{merged:?}");

    // Cut on facing edges but at different heights: not one object.
    let left = grid.tiles()[0].unmap_box(corners(0.40, 0.10, 0.55, 0.15), grid.canvas());
    let right = grid.tiles()[1].unmap_box(corners(0.45, 0.20, 0.60, 0.25), grid.canvas());
    let per_tile = vec![
        vec![Detection::new(DOG, 0.8, left.clamped())],
        vec![Detection::new(DOG, 0.8, right.clamped())],
        vec![],
        vec![],
    ];
    let merged = merge_tiles(&grid, &per_tile, &MergeConfig::default());
    assert_eq!(merged.len(), 2, "{merged:?}");
}

#[test]
fn a_piece_of_an_object_another_tile_sees_whole_is_dropped() {
    // x 614..870 px: the right tile sees all of it; the left one a 90 px piece, cut at 704 px
    // (IoU 0.35 with the whole, under the NMS threshold).
    let object = corners(0.48, 0.10, 0.68, 0.20);
    let merged = merge(&[(DOG, 0.8, object)]);
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert_box_close(merged[0].bbox, object, 1e-5);
}

#[test]
fn nms_is_class_agnostic_and_prefers_uncut_boxes() {
    // x 640..717 px: the left tile cuts it at 704 px and calls it a cat with a high score; the
    // right tile sees all of it as a dog. IoU 0.83.
    let object = corners(0.50, 0.10, 0.56, 0.20);
    let grid = TileGrid::main();
    let mut per_tile = seen_by_tiles(&grid, &[(DOG, 0.5, object)]);
    per_tile[0][0].class = ObjectClass::Cat;
    per_tile[0][0].score = 0.95;
    let merged = merge_tiles(&grid, &per_tile, &MergeConfig::default());
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert_eq!(merged[0].class, DOG);

    // Two uncut boxes overlapping a lot: the higher score wins, whatever the class.
    let a = corners(0.10, 0.10, 0.20, 0.20);
    let b = corners(0.11, 0.10, 0.21, 0.20);
    let merged = merge(&[(DOG, 0.6, a), (ObjectClass::Cat, 0.7, b)]);
    assert_eq!(merged.len(), 1, "{merged:?}");
    assert_eq!(merged[0].class, ObjectClass::Cat);
}

#[test]
fn tall_boxes_are_dropped_and_the_rest_sorted_by_score() {
    // 0.5 of the frame tall, in the left column: the sub stream owns it. The bottom-left tile's
    // piece of it goes too.
    let tall = corners(0.10, 0.02, 0.20, 0.52);
    let small = corners(0.70, 0.70, 0.75, 0.80);
    let other = corners(0.30, 0.70, 0.35, 0.80);
    let merged = merge(&[(DOG, 0.9, tall), (DOG, 0.5, small), (DOG, 0.7, other)]);
    let boxes: Vec<(f32, BBox)> = merged.iter().map(|d| (d.score, d.bbox)).collect();
    assert_eq!(boxes.len(), 2, "{merged:?}");
    assert!((boxes[0].0 - 0.7).abs() < 1e-6);
    assert_box_close(boxes[0].1, other, 1e-5);
    assert_box_close(boxes[1].1, small, 1e-5);
    assert_eq!(merge(&[]), []);
}

#[test]
fn crop_squares_are_clamped_and_kept_inside_the_frame() {
    let planner = CropPlanner::main();
    assert_eq!(planner.canvas(), MAIN_CANVAS);
    // 3x the larger side (h 0.1 = 72 px), centred.
    assert_eq!(
        planner.square(BBox::from_centre(0.5, 0.5, 0.05, 0.1)),
        r(532, 252, 216, 216)
    );
    // Tiny: at least 192 px.
    assert_eq!(
        planner.square(BBox::from_centre(0.5, 0.5, 0.01, 0.02)).w,
        192
    );
    // Large: at most 720 px (the frame height), and inside the frame.
    let big = planner.square(BBox::from_centre(0.5, 0.5, 0.2, 0.5));
    assert_eq!(big, r(280, 0, 720, 720));
    // Width decides when it is the larger side in pixels: 0.1 x 1280 = 128 px.
    assert_eq!(planner.square(BBox::from_centre(0.5, 0.5, 0.1, 0.1)).w, 384);
    // Shifted inside at the corners.
    assert_eq!(
        planner.square(BBox::new(0.0, 0.0, 0.05, 0.1)),
        r(0, 0, 216, 216)
    );
    assert_eq!(
        planner.square(BBox::new(0.97, 0.92, 0.03, 0.08)),
        r(1088, 528, 192, 192)
    );
}

#[test]
fn crops_of_nearby_tracks_merge_and_at_most_two_are_planned() {
    let planner = CropPlanner::main();
    let a = BBox::from_centre(0.40, 0.50, 0.05, 0.1);
    let b = BBox::from_centre(0.45, 0.52, 0.05, 0.1);
    let plan = planner.plan(&[a, b]);
    assert_eq!(plan.len(), 1, "{plan:?}");
    assert_eq!(plan[0].targets, [0, 1]);
    let rect = plan[0].rect;
    assert_eq!(rect.w, rect.h);
    assert!(rect.w <= 324, "at most 1.5x the 216 px squares: {rect:?}");
    for t in [a, b] {
        let s = planner.square(t);
        assert!(s.x >= rect.x && s.x1() <= rect.x1() && s.y >= rect.y && s.y1() <= rect.y1());
    }

    // Far apart: one each; a third far one is left out (priority order).
    let c = BBox::from_centre(0.9, 0.2, 0.05, 0.1);
    let d = BBox::from_centre(0.1, 0.8, 0.05, 0.1);
    let plan = planner.plan(&[a, c, d]);
    let targets: Vec<&[usize]> = plan.iter().map(|c| c.targets.as_slice()).collect();
    assert_eq!(targets, [[0].as_slice(), &[1]]);

    // The first and third merge, so the second still gets a crop.
    let plan = planner.plan(&[a, c, b, d]);
    let targets: Vec<&[usize]> = plan.iter().map(|c| c.targets.as_slice()).collect();
    assert_eq!(targets, [[0, 2].as_slice(), &[1]]);

    // A config with one crop, and bad targets skipped.
    let one = CropPlanner::new(
        MAIN_CANVAS,
        CropConfig {
            max_crops: 1,
            ..CropConfig::default()
        },
    );
    assert_eq!(one.plan(&[c, d]).len(), 1);
    assert_eq!(one.config().max_crops, 1);
    let nan = BBox::new(f32::NAN, 0.5, 0.1, 0.1);
    assert_eq!(planner.plan(&[nan, c])[0].targets, [1]);
    assert_eq!(planner.plan(&[]), []);
}

#[test]
fn crop_detections_map_back_without_the_ones_cut_by_the_crop() {
    let planner = CropPlanner::main();
    let canvas = planner.canvas();
    let inside = r(532, 252, 216, 216);
    let dets = [
        Detection::new(DOG, 0.9, BBox::new(0.4, 0.4, 0.2, 0.2)),
        // Touches the crop's left edge, which is inside the frame: cut.
        Detection::new(DOG, 0.9, BBox::new(0.01, 0.4, 0.2, 0.2)),
        // Touches the bottom edge.
        Detection::new(DOG, 0.9, BBox::new(0.4, 0.7, 0.2, 0.29)),
    ];
    let mapped = planner.map_detections(inside, &dets);
    assert_eq!(mapped.len(), 1, "{mapped:?}");
    assert_box_close(
        mapped[0].bbox,
        BBox::new(
            (532.0 + 86.4) / 1280.0,
            (252.0 + 86.4) / 720.0,
            43.2 / 1280.0,
            43.2 / 720.0,
        ),
        1e-6,
    );
    assert_box_close(
        inside.to_bbox(canvas),
        BBox::new(532.0 / 1280.0, 252.0 / 720.0, 216.0 / 1280.0, 0.3),
        1e-6,
    );

    // In the top-left corner, the crop's left and top edges are the frame's: kept there.
    let corner = r(0, 0, 216, 216);
    let dets = [
        Detection::new(DOG, 0.9, BBox::new(0.0, 0.0, 0.2, 0.2)),
        Detection::new(DOG, 0.9, BBox::new(0.85, 0.3, 0.15, 0.2)),
    ];
    let mapped = planner.map_detections(corner, &dets);
    assert_eq!(mapped.len(), 1, "{mapped:?}");
    assert_box_close(
        mapped[0].bbox,
        BBox::new(0.0, 0.0, 43.2 / 1280.0, 43.2 / 720.0),
        1e-6,
    );
}

/// A `w` x `h` rgb24 frame, `f(x, y)` per pixel.
fn frame_of(w: u32, h: u32, f: impl Fn(u32, u32) -> [u8; 3]) -> Vec<u8> {
    (0..h)
        .flat_map(|y| (0..w).map(move |x| (x, y)))
        .flat_map(|(x, y)| f(x, y))
        .collect()
}

/// ffmpeg's bicubic (libswscale defaults `B = 0`, `C = 0.6`: the Keys cubic with `a = -0.6`).
fn keys_cubic(x: f64) -> f64 {
    let a = -0.6;
    let x = x.abs();
    if x < 1.0 {
        ((a + 2.0) * x - (a + 3.0)) * x * x + 1.0
    } else if x < 2.0 {
        ((a * x - 5.0 * a) * x + 8.0 * a) * x - 4.0 * a
    } else {
        0.0
    }
}

/// The triangle (bilinear) kernel.
fn triangle(x: f64) -> f64 {
    (1.0 - x.abs()).max(0.0)
}

/// Reference 1-D resample of `n_out` samples from `src_len` source samples at `pos`: pixel
/// centres aligned, the kernel (reaching `reach` kernel units) widened by the scale when
/// shrinking, taps past the edges clamped to the edge sample. Returns (index, weight) pairs
/// summing to 1.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn reference_taps(
    src_len: u32,
    n_out: u32,
    o: u32,
    kernel: fn(f64) -> f64,
    reach: f64,
) -> Vec<(usize, f64)> {
    let scale = f64::from(src_len) / f64::from(n_out);
    let unit = scale.max(1.0);
    let centre = (f64::from(o) + 0.5) * scale - 0.5;
    let lo = (centre - reach * unit).floor() as i64;
    let hi = (centre + reach * unit).ceil() as i64;
    let taps: Vec<(usize, f64)> = (lo..=hi)
        .map(|i| {
            let w = kernel((i as f64 - centre) / unit);
            (i.clamp(0, i64::from(src_len) - 1) as usize, w)
        })
        .filter(|&(_, w)| w != 0.0)
        .collect();
    let sum: f64 = taps.iter().map(|t| t.1).sum();
    taps.into_iter().map(|(i, w)| (i, w / sum)).collect()
}

/// Reference separable resize of one channel of `rect` (unrounded, unclamped).
#[allow(clippy::cast_possible_truncation)] // tap indexes are inside the rect
fn reference_resize(
    sample: impl Fn(u32, u32) -> f64,
    rect: Rect,
    size: (u32, u32),
    kernel: fn(f64) -> f64,
    reach: f64,
) -> Vec<f64> {
    let mut out = Vec::with_capacity((size.0 * size.1) as usize);
    for oy in 0..size.1 {
        let ty = reference_taps(rect.h, size.1, oy, kernel, reach);
        for ox in 0..size.0 {
            let tx = reference_taps(rect.w, size.0, ox, kernel, reach);
            let mut acc = 0.0;
            for &(y, wy) in &ty {
                for &(x, wx) in &tx {
                    acc += wy * wx * sample(rect.x + x as u32, rect.y + y as u32);
                }
            }
            out.push(acc);
        }
    }
    out
}

#[test]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn bicubic_resize_matches_a_reference_within_one() {
    // A gradient with a bump, so the cubic's negative lobes matter.
    let value = |x: u32, y: u32| -> [u8; 3] {
        let bump = if (90..110).contains(&x) && (60..140).contains(&y) {
            60
        } else {
            0
        };
        [(x / 2 + bump) as u8, y as u8, 255 - x as u8]
    };
    let data = frame_of(256, 256, value);
    let src = Rgb24Frame::new(256, 256, &data).unwrap();
    let mut resampler = Resampler::new();
    let mut out = Vec::new();
    for (rect, size) in [
        // Upscaled about 2x (a small crop), shrunk about 2x (a tile, a large crop), more.
        (r(16, 32, 200, 180), (384, 384)),
        (r(16, 32, 200, 180), (100, 100)),
        (r(0, 0, 256, 256), (64, 30)),
        (r(100, 5, 3, 250), (5, 120)),
    ] {
        resampler.crop_resize(&src, rect, size, &mut out).unwrap();
        assert_eq!(out.len(), (size.0 * size.1 * 3) as usize);
        for c in 0..3 {
            let want = reference_resize(
                |x, y| f64::from(value(x, y)[c]),
                rect,
                size,
                keys_cubic,
                2.0,
            );
            for (i, w) in want.iter().enumerate() {
                let got = f64::from(out[i * 3 + c]);
                assert!(
                    (got - w.round().clamp(0.0, 255.0)).abs() <= 1.0,
                    "{rect:?} -> {size:?} at {i} channel {c}: {got} vs {w}"
                );
            }
        }
    }
    // The one-off helper gives the same pixels.
    let again = crop_resize_rgb24(&src, r(100, 5, 3, 250), (5, 120)).unwrap();
    assert_eq!(again, out);
}

#[test]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn bicubic_keeps_a_sharp_edge_sharper_than_bilinear() {
    // A vertical black/white edge, off the pixel grid of every output size.
    let value = |x: u32, _y: u32| if x < 301 { 0u8 } else { 255 };
    let data = frame_of(704, 396, |x, y| [value(x, y); 3]);
    let src = Rgb24Frame::new(704, 396, &data).unwrap();
    // A tile (704x396 -> 384, shrunk) and a small crop (192 -> 384, enlarged).
    for (rect, size) in [
        (r(0, 0, 704, 396), (384, 384)),
        (r(205, 100, 192, 192), (384, 384)),
    ] {
        let got = crop_resize_rgb24(&src, rect, size).unwrap();
        let row: Vec<f64> = (0..size.0)
            .map(|x| f64::from(got[((size.1 / 2 * size.0 + x) * 3) as usize]))
            .collect();
        let bilinear = reference_resize(|x, y| f64::from(value(x, y)), rect, size, triangle, 1.0);
        let bilinear_row = &bilinear[(size.1 / 2 * size.0) as usize..][..size.0 as usize];
        // Steepest step between neighbouring output pixels.
        let steepest = |row: &[f64]| {
            row.windows(2)
                .map(|w| (w[1] - w[0]).abs())
                .fold(0.0, f64::max)
        };
        // Pixels part way between black and white (the blurred band).
        let blurred = |row: &[f64]| row.iter().filter(|v| **v > 25.0 && **v < 230.0).count();
        assert!(
            steepest(&row) > steepest(bilinear_row) + 10.0,
            "{rect:?}: bicubic step {} vs bilinear {}",
            steepest(&row),
            steepest(bilinear_row)
        );
        assert!(
            blurred(&row) <= blurred(bilinear_row),
            "{rect:?}: bicubic band {} vs bilinear {}",
            blurred(&row),
            blurred(bilinear_row)
        );
    }
}

#[test]
#[allow(clippy::cast_possible_truncation)] // under 256
fn resize_copies_at_the_same_size_and_keeps_flat_colours() {
    let data = frame_of(40, 30, |x, y| {
        [(x * 6) as u8, (y * 8) as u8, ((x + y) % 7) as u8]
    });
    let src = Rgb24Frame::new(40, 30, &data).unwrap();
    let rect = r(5, 4, 20, 10);
    let copy = crop_resize_rgb24(&src, rect, (20, 10)).unwrap();
    let want: Vec<u8> = (4..14)
        .flat_map(|y| (5..25).map(move |x| (x, y)))
        .flat_map(|(x, y)| data[(y * 40 + x) * 3..][..3].to_vec())
        .collect();
    assert_eq!(copy, want);

    let flat = frame_of(1280, 720, |_, _| [12, 200, 77]);
    let src = Rgb24Frame::new(1280, 720, &flat).unwrap();
    for &tile in TileGrid::main().tiles() {
        let out = crop_resize_rgb24(&src, tile, (384, 384)).unwrap();
        assert!(out.as_chunks::<3>().0.iter().all(|p| *p == [12, 200, 77]));
    }
}

#[test]
fn resize_refuses_rects_outside_the_frame_and_empty_outputs() {
    let data = vec![0u8; 8 * 4 * 3];
    let src = Rgb24Frame::new(8, 4, &data).unwrap();
    for rect in [
        r(0, 0, 9, 4),
        r(4, 2, 4, 3),
        r(0, 0, 0, 4),
        r(u32::MAX, 0, 2, 2),
    ] {
        assert_eq!(
            crop_resize_rgb24(&src, rect, (4, 4)),
            Err(TilingError::RectOutside {
                rect,
                frame: (8, 4)
            })
        );
    }
    assert_eq!(
        crop_resize_rgb24(&src, r(0, 0, 8, 4), (0, 4)),
        Err(TilingError::EmptyOutput((0, 4)))
    );
}

/// A grey `MAIN_CANVAS` frame with magenta rectangles at these full-frame boxes.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn main_frame(objects: &[BBox]) -> Vec<u8> {
    let (w, h) = (MAIN_CANVAS.0 as f32, MAIN_CANVAS.1 as f32);
    let px: Vec<[u32; 4]> = objects
        .iter()
        .map(|b| {
            [
                (b.x * w).round() as u32,
                (b.y * h).round() as u32,
                (b.x1() * w).round() as u32,
                (b.y1() * h).round() as u32,
            ]
        })
        .collect();
    frame_of(MAIN_CANVAS.0, MAIN_CANVAS.1, |x, y| {
        if px
            .iter()
            .any(|&[x0, y0, x1, y1]| (x0..x1).contains(&x) && (y0..y1).contains(&y))
        {
            MAGENTA
        } else {
            [96, 110, 90]
        }
    })
}

/// One tile pass the way the daemon runs it: resize each tile to the detector input, detect,
/// merge.
fn tile_pass(frame: &[u8], detector: &mut FakeDetector) -> Vec<Detection> {
    let grid = TileGrid::main();
    let src = Rgb24Frame::new(MAIN_CANVAS.0, MAIN_CANVAS.1, frame).unwrap();
    let (iw, ih) = detector.input_size();
    let mut resampler = Resampler::new();
    let mut input = Vec::new();
    let per_tile: Vec<Vec<Detection>> = grid
        .tiles()
        .iter()
        .map(|&tile| {
            resampler
                .crop_resize(&src, tile, (iw, ih), &mut input)
                .unwrap();
            detector
                .detect(&Rgb24Frame::new(iw, ih, &input).unwrap())
                .unwrap()
        })
        .collect();
    merge_tiles(&grid, &per_tile, &MergeConfig::default())
}

#[test]
fn tile_pass_with_the_colour_blob_fake_end_to_end() {
    // 64 px tall in the 384 input is about 0.165 of a tile, 0.09 of the frame.
    let mut detector = FakeDetector::color_blob(MAGENTA, DOG, 0.9, 64);

    // A small dog on the centre cross, cut into four.
    let dog = corners(0.42, 0.40, 0.58, 0.58);
    let found = tile_pass(&main_frame(&[dog]), &mut detector);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_box_close(found[0].bbox, dog, 0.01);
    assert_eq!(detector.calls(), 4);

    // One in a single tile, and one too small for the tiles (the size cliff).
    let dog = corners(0.10, 0.10, 0.20, 0.25);
    let tiny = corners(0.70, 0.70, 0.74, 0.76);
    let found = tile_pass(&main_frame(&[dog, tiny]), &mut detector);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_box_close(found[0].bbox, dog, 0.01);

    // A follow crop around the tiny one gets it (192 px square, upscaled 2x).
    let planner = CropPlanner::main();
    let plan = planner.plan(&[tiny]);
    assert_eq!(plan.len(), 1);
    let crop = plan[0].rect;
    assert_eq!(crop.w, 192);
    let frame = main_frame(&[dog, tiny]);
    let src = Rgb24Frame::new(MAIN_CANVAS.0, MAIN_CANVAS.1, &frame).unwrap();
    let input = crop_resize_rgb24(&src, crop, (384, 384)).unwrap();
    let dets = detector
        .detect(&Rgb24Frame::new(384, 384, &input).unwrap())
        .unwrap();
    let found = planner.map_detections(crop, &dets);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_box_close(found[0].bbox, tiny, 0.005);
}
