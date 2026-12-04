//! Small-object passes over the main stream (phase 2b): 2x2 overlapping tiles and square follow
//! crops cut out of one rgb24 canvas frame, resized to the detector input, with their
//! detections mapped back to the full frame and the tiles' detections merged.
//!
//! The main reader scales every main frame to [`MAIN_CANVAS`], so canvas pixels are the full
//! camera frame. Boxes in and out are normalised like every other detection: to the region the
//! detector saw (a tile or crop, stretched to its square input) on the way in, to the full frame
//! on the way out. Pure: no I/O, no clock.

use crate::detector::{BBox, Detection, Rgb24Frame, rgb24_len};

/// The canvas every main frame is scaled to (16:9, like the camera's main stream).
pub const MAIN_CANVAS: (u32, u32) = (1280, 720);
/// Tiles per side of the main canvas.
pub const TILE_GRID: u32 = 2;
/// How much bigger than `canvas / grid` a tile is (0.1: interior seams overlap by 10% of the
/// canvas).
pub const TILE_OVERLAP: f64 = 0.1;

/// A rectangle of canvas pixels: top-left corner (`x`, `y`), width `w` and height `h`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

impl Rect {
    pub const fn new(x: u32, y: u32, w: u32, h: u32) -> Self {
        Self { x, y, w, h }
    }

    /// Right edge (exclusive).
    pub const fn x1(self) -> u32 {
        self.x.saturating_add(self.w)
    }

    /// Bottom edge (exclusive).
    pub const fn y1(self) -> u32 {
        self.y.saturating_add(self.h)
    }

    /// Non-empty and inside a canvas of `canvas` (width, height).
    pub const fn fits(self, canvas: (u32, u32)) -> bool {
        self.w > 0 && self.h > 0 && self.x1() <= canvas.0 && self.y1() <= canvas.1
    }

    /// This rectangle normalised to the canvas (the tracker's view region for a crop).
    pub fn to_bbox(self, canvas: (u32, u32)) -> BBox {
        self.map_box(BBox::new(0.0, 0.0, 1.0, 1.0), canvas)
    }

    /// A box normalised to this rectangle (what the detector returns for it), normalised to the
    /// canvas instead.
    pub fn map_box(self, b: BBox, canvas: (u32, u32)) -> BBox {
        let (cw, ch) = (canvas.0 as f32, canvas.1 as f32);
        let (w, h) = (self.w as f32, self.h as f32);
        BBox::new(
            (self.x as f32 + b.x * w) / cw,
            (self.y as f32 + b.y * h) / ch,
            b.w * w / cw,
            b.h * h / ch,
        )
    }

    /// The inverse of [`Self::map_box`]: a canvas-normalised box, normalised to this rectangle
    /// (not clamped, so it may reach outside 0..1).
    pub fn unmap_box(self, b: BBox, canvas: (u32, u32)) -> BBox {
        let (cw, ch) = (canvas.0 as f32, canvas.1 as f32);
        let (w, h) = (self.w as f32, self.h as f32);
        BBox::new(
            (b.x * cw - self.x as f32) / w,
            (b.y * ch - self.y as f32) / h,
            b.w * cw / w,
            b.h * ch / h,
        )
    }

    /// Which edges of this rectangle lie inside the canvas (not on its border).
    fn interior_edges(self, canvas: (u32, u32)) -> u8 {
        let mut edges = 0;
        if self.x > 0 {
            edges |= LEFT;
        }
        if self.y > 0 {
            edges |= TOP;
        }
        if self.x1() < canvas.0 {
            edges |= RIGHT;
        }
        if self.y1() < canvas.1 {
            edges |= BOTTOM;
        }
        edges
    }
}

/// A detection made on `rect` (normalised to it), normalised to the canvas instead.
pub fn map_detection(d: &Detection, rect: Rect, canvas: (u32, u32)) -> Detection {
    Detection::new(d.class, d.score, rect.map_box(d.bbox, canvas))
}

// Box edges, as bits.
const LEFT: u8 = 1;
const TOP: u8 = 2;
const RIGHT: u8 = 4;
const BOTTOM: u8 = 8;

/// The edges of `b` (normalised to its region) within `margin` of the region's edges in
/// `edges`.
fn edges_near(b: BBox, edges: u8, margin: f32) -> u8 {
    let mut near = 0;
    if edges & LEFT != 0 && b.x <= margin {
        near |= LEFT;
    }
    if edges & TOP != 0 && b.y <= margin {
        near |= TOP;
    }
    if edges & RIGHT != 0 && b.x1() >= 1.0 - margin {
        near |= RIGHT;
    }
    if edges & BOTTOM != 0 && b.y1() >= 1.0 - margin {
        near |= BOTTOM;
    }
    near
}

/// Python's `int(round(v)) // 2 * 2` for `v >= 0` (`round` ties to even), as in
/// `apps/server/test/real/offline-detect.py`.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // 0 <= v <= a canvas side
fn round_down_even(v: f64) -> u32 {
    (v.round_ties_even() as u32) / 2 * 2
}

/// Overlapping tiles covering a canvas, row-major (left to right, then top to bottom).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TileGrid {
    canvas: (u32, u32),
    grid: u32,
    tiles: Vec<Rect>,
}

impl TileGrid {
    /// `grid` x `grid` tiles over `canvas` (width, height), each `1 + overlap` times
    /// `canvas / grid`, spread evenly from edge to edge. The formula of `tiles()` in
    /// `apps/server/test/real/offline-detect.py`, where the gain was measured.
    pub fn new(canvas: (u32, u32), grid: u32, overlap: f64) -> Self {
        assert!(grid >= 1, "a tile grid needs at least one tile per side");
        assert!(canvas.0 > 0 && canvas.1 > 0, "empty canvas");
        let side = |len: u32| {
            round_down_even(f64::from(len) / f64::from(grid) * (1.0 + overlap)).clamp(1, len)
        };
        let starts = |len: u32, tile: u32| -> Vec<u32> {
            (0..grid)
                .map(|i| {
                    if grid == 1 {
                        0
                    } else {
                        round_down_even(f64::from(i * (len - tile)) / f64::from(grid - 1))
                    }
                })
                .collect()
        };
        let (tw, th) = (side(canvas.0), side(canvas.1));
        let (xs, ys) = (starts(canvas.0, tw), starts(canvas.1, th));
        let tiles = ys
            .iter()
            .flat_map(|&y| xs.iter().map(move |&x| Rect::new(x, y, tw, th)))
            .collect();
        Self {
            canvas,
            grid,
            tiles,
        }
    }

    /// The main stream's grid: 2x2 tiles of 704x396 over [`MAIN_CANVAS`].
    pub fn main() -> Self {
        Self::new(MAIN_CANVAS, TILE_GRID, TILE_OVERLAP)
    }

    /// (width, height) of the canvas.
    pub const fn canvas(&self) -> (u32, u32) {
        self.canvas
    }

    /// Tiles per side.
    pub const fn grid(&self) -> u32 {
        self.grid
    }

    /// The tiles, row-major.
    pub fn tiles(&self) -> &[Rect] {
        &self.tiles
    }
}

/// Tuning of [`merge_tiles`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MergeConfig {
    /// A box edge within this distance (normalised to its tile) of an interior tile edge is cut
    /// by that edge: the object goes on in the next tile.
    pub cut_margin: f32,
    /// Class-agnostic NMS: of two boxes overlapping by more than this `IoU`, the uncut one, or
    /// else the higher score, is kept.
    pub nms_iou: f32,
    /// A cut box with at least this fraction of its area inside a kept box of the same class is
    /// a piece of that object (seen whole in the neighbouring tile) and is dropped.
    pub fragment_overlap: f32,
    /// Seam join: two boxes cut on the facing edges of neighbouring tiles must overlap by at
    /// least this fraction of the shorter one along the seam.
    pub seam_overlap: f32,
    /// Merged boxes taller than this (fraction of the frame) are dropped: the sub stream owns
    /// large objects.
    pub max_h: f32,
}

impl Default for MergeConfig {
    fn default() -> Self {
        Self {
            cut_margin: 0.01,
            nms_iou: 0.5,
            fragment_overlap: 0.6,
            seam_overlap: 0.5,
            max_h: 0.45,
        }
    }
}

/// A full-frame detection and the edges where a tile cut it.
#[derive(Debug, Clone, Copy)]
struct Piece {
    det: Detection,
    cut: u8,
}

/// Length of the overlap of the spans `[a0, a1]` and `[b0, b1]` (0 when disjoint).
fn overlap(a0: f32, a1: f32, b0: f32, b1: f32) -> f32 {
    (a1.min(b1) - a0.max(b0)).max(0.0)
}

/// `a` and `b` joined across a seam: same class, `a` cut on its right (bottom) edge, `b` on its
/// left (top) edge further right (down), meeting and overlapping enough along the seam.
fn join(a: &Piece, b: &Piece, config: &MergeConfig) -> Option<Piece> {
    if a.det.class != b.det.class {
        return None;
    }
    let (ab, bb) = (a.det.bbox, b.det.bbox);
    let across_x = a.cut & RIGHT != 0
        && b.cut & LEFT != 0
        && ab.x < bb.x
        && bb.x <= ab.x1()
        && overlap(ab.y, ab.y1(), bb.y, bb.y1()) >= config.seam_overlap * ab.h.min(bb.h);
    let across_y = a.cut & BOTTOM != 0
        && b.cut & TOP != 0
        && ab.y < bb.y
        && bb.y <= ab.y1()
        && overlap(ab.x, ab.x1(), bb.x, bb.x1()) >= config.seam_overlap * ab.w.min(bb.w);
    let cut = if across_x {
        (a.cut & !RIGHT) | (b.cut & !LEFT)
    } else if across_y {
        (a.cut & !BOTTOM) | (b.cut & !TOP)
    } else {
        return None;
    };
    let bbox = BBox::from_corners(
        ab.x.min(bb.x),
        ab.y.min(bb.y),
        ab.x1().max(bb.x1()),
        ab.y1().max(bb.y1()),
    );
    Some(Piece {
        det: Detection::new(a.det.class, a.det.score.max(b.det.score), bbox),
        cut,
    })
}

/// Merges one tile pass into full-frame detections, sorted by score (highest first).
/// `per_tile[i]` holds the detector's output for `grid.tiles()[i]` (normalised to that tile).
///
/// 1. Boxes are mapped to the full frame; edges near an interior tile edge are flagged cut.
/// 2. Seam join: same-class boxes cut on the facing edges of neighbouring tiles, overlapping
///    enough along the seam, become their union (max score). Repeated, so the four corners of
///    an object on the centre cross join into one.
/// 3. Class-agnostic NMS, uncut boxes first, then by score; a cut box mostly inside a kept box
///    of its class is dropped too (the neighbouring tile saw the whole object).
/// 4. Boxes taller than `max_h` are dropped.
pub fn merge_tiles(
    grid: &TileGrid,
    per_tile: &[Vec<Detection>],
    config: &MergeConfig,
) -> Vec<Detection> {
    let canvas = grid.canvas();
    let mut pieces: Vec<Piece> = grid
        .tiles()
        .iter()
        .zip(per_tile)
        .flat_map(|(&tile, dets)| {
            let edges = tile.interior_edges(canvas);
            dets.iter().map(move |d| Piece {
                det: map_detection(d, tile, canvas),
                cut: edges_near(d.bbox, edges, config.cut_margin),
            })
        })
        .collect();

    'join: loop {
        for i in 0..pieces.len() {
            for j in 0..pieces.len() {
                if i == j {
                    continue;
                }
                if let Some(joined) = join(&pieces[i], &pieces[j], config) {
                    pieces[i] = joined;
                    pieces.swap_remove(j);
                    continue 'join;
                }
            }
        }
        break;
    }

    pieces.sort_by(|a, b| {
        (a.cut != 0)
            .cmp(&(b.cut != 0))
            .then(b.det.score.total_cmp(&a.det.score))
    });
    let mut kept: Vec<Detection> = Vec::with_capacity(pieces.len());
    for p in pieces {
        let b = p.det.bbox;
        let suppressed = kept.iter().any(|k| {
            k.bbox.iou(&b) > config.nms_iou
                || (p.cut != 0
                    && k.class == p.det.class
                    && b.area() > 0.0
                    && intersection(k.bbox, b) >= config.fragment_overlap * b.area())
        });
        if !suppressed {
            kept.push(p.det);
        }
    }
    kept.retain(|d| d.bbox.h <= config.max_h);
    kept.sort_by(|a, b| b.score.total_cmp(&a.score));
    kept
}

/// Area of the intersection of two boxes.
fn intersection(a: BBox, b: BBox) -> f32 {
    overlap(a.x, a.x1(), b.x, b.x1()) * overlap(a.y, a.y1(), b.y, b.y1())
}

/// Tuning of [`CropPlanner`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CropConfig {
    /// Crop side as a multiple of the target's larger side, in canvas pixels.
    pub scale: f32,
    /// Smallest crop side, canvas pixels (half the 384 input: at most a 2x upscale).
    pub min_side: u32,
    /// Largest crop side, canvas pixels (also capped by the canvas height).
    pub max_side: u32,
    /// Crops per frame at most.
    pub max_crops: usize,
    /// Two crops become one when the square around both is at most this many times the larger
    /// one's side.
    pub merge_ratio: f32,
    /// Detections within this distance (normalised to the crop) of a crop edge inside the frame
    /// are dropped: the crop cut them.
    pub edge_margin: f32,
}

impl Default for CropConfig {
    fn default() -> Self {
        Self {
            scale: 3.0,
            min_side: 192,
            max_side: 720,
            max_crops: 2,
            merge_ratio: 1.5,
            edge_margin: 0.02,
        }
    }
}

/// One planned crop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Crop {
    /// Square, inside the canvas.
    pub rect: Rect,
    /// Indexes of the targets (as passed to [`CropPlanner::plan`]) this crop covers.
    pub targets: Vec<usize>,
}

/// Plans square follow crops around small tracks and maps their detections back.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CropPlanner {
    canvas: (u32, u32),
    config: CropConfig,
}

/// `v` rounded to a whole pixel in `0..=max`.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to 0..=max first
fn px(v: f32, max: u32) -> u32 {
    if v.is_finite() {
        v.round().clamp(0.0, max as f32) as u32
    } else {
        0
    }
}

impl CropPlanner {
    pub const fn new(canvas: (u32, u32), config: CropConfig) -> Self {
        Self { canvas, config }
    }

    /// For [`MAIN_CANVAS`] with the default config.
    pub fn main() -> Self {
        Self::new(MAIN_CANVAS, CropConfig::default())
    }

    pub const fn canvas(&self) -> (u32, u32) {
        self.canvas
    }

    pub const fn config(&self) -> &CropConfig {
        &self.config
    }

    /// The largest square that fits the canvas and the config.
    fn side_limit(&self) -> u32 {
        self.config.max_side.min(self.canvas.0).min(self.canvas.1)
    }

    /// A square of `side` pixels centred on (`cx`, `cy`), shifted inside the canvas.
    fn square_at(&self, cx: f32, cy: f32, side: u32) -> Rect {
        let half = side as f32 / 2.0;
        Rect::new(
            px(cx - half, self.canvas.0 - side),
            px(cy - half, self.canvas.1 - side),
            side,
            side,
        )
    }

    /// The square crop around one target (a full-frame box, e.g. a track's Kalman box): side
    /// `scale` times its larger pixel side, clamped to `min_side..=max_side`, centred on it and
    /// shifted inside the frame. Square in pixels, so the detector sees it unstretched.
    pub fn square(&self, target: BBox) -> Rect {
        let (cw, ch) = (self.canvas.0 as f32, self.canvas.1 as f32);
        let limit = self.side_limit();
        let larger = (target.w * cw).max(target.h * ch);
        let side = px(self.config.scale * larger, limit).max(self.config.min_side.min(limit));
        let (cx, cy) = target.centre();
        self.square_at(cx * cw, cy * ch, side)
    }

    /// The square around both crops, when it is small enough to replace them.
    fn union(&self, a: Rect, b: Rect) -> Option<Rect> {
        let (x0, y0) = (a.x.min(b.x), a.y.min(b.y));
        let (x1, y1) = (a.x1().max(b.x1()), a.y1().max(b.y1()));
        let side = (x1 - x0).max(y1 - y0);
        let fits = side <= self.side_limit()
            && side as f32 <= self.config.merge_ratio * a.w.max(b.w) as f32;
        fits.then(|| {
            let cx = (x0 + x1) as f32 / 2.0;
            let cy = (y0 + y1) as f32 / 2.0;
            self.square_at(cx, cy, side)
        })
    }

    /// Crops for `targets` (full-frame boxes, highest priority first): one square each, merged
    /// while two fit in one square at most `merge_ratio` times the larger, then the first
    /// `max_crops`. Targets with non-finite coordinates are skipped.
    pub fn plan(&self, targets: &[BBox]) -> Vec<Crop> {
        let mut crops: Vec<Crop> = targets
            .iter()
            .enumerate()
            .filter(|(_, t)| t.to_array().iter().all(|v| v.is_finite()))
            .map(|(i, &t)| Crop {
                rect: self.square(t),
                targets: vec![i],
            })
            .collect();
        'merge: loop {
            for i in 0..crops.len() {
                for j in i + 1..crops.len() {
                    if let Some(rect) = self.union(crops[i].rect, crops[j].rect) {
                        let other = crops.remove(j);
                        crops[i].rect = rect;
                        crops[i].targets.extend(other.targets);
                        continue 'merge;
                    }
                }
            }
            break;
        }
        crops.truncate(self.config.max_crops);
        crops
    }

    /// A crop's detections (normalised to the crop) normalised to the full frame, without the
    /// ones within `edge_margin` of a crop edge that is not the frame edge (cut by the crop).
    pub fn map_detections(&self, crop: Rect, detections: &[Detection]) -> Vec<Detection> {
        let edges = crop.interior_edges(self.canvas);
        detections
            .iter()
            .filter(|d| edges_near(d.bbox, edges, self.config.edge_margin) == 0)
            .map(|d| map_detection(d, crop, self.canvas))
            .collect()
    }
}

/// Why a crop could not be resized.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TilingError {
    #[error("rect {rect:?} is empty or not inside the {frame:?} frame (width, height)")]
    RectOutside { rect: Rect, frame: (u32, u32) },
    #[error("output size {0:?} is empty")]
    EmptyOutput((u32, u32)),
}

/// Resampling weights along one axis.
#[derive(Debug, Clone, Default)]
struct Axis {
    /// (source length, output length) the weights are for.
    key: Option<(u32, u32)>,
    /// Per output sample: first source index and number of taps.
    spans: Vec<(usize, usize)>,
    /// Per output sample, `stride` weights summing to 1 (the first `taps` are used; bicubic
    /// weights may be negative).
    weights: Vec<f32>,
    stride: usize,
}

/// ffmpeg's default bicubic parameters (`libswscale`: `B = 0`, `C = 0.6`, the Keys cubic with
/// `a = -0.6`), so `scale=...:flags=bicubic` is the reference.
const CUBIC_B: f64 = 0.0;
const CUBIC_C: f64 = 0.6;

/// The Mitchell-Netravali cubic with [`CUBIC_B`] and [`CUBIC_C`] at distance `x` (in units of
/// the kernel's support / 2): 1 at 0, 0 at every other whole number, 0 from 2 on.
fn cubic(x: f64) -> f64 {
    let (b, c) = (CUBIC_B, CUBIC_C);
    let x = x.abs();
    if x < 1.0 {
        ((12.0 - 9.0 * b - 6.0 * c) * x * x * x
            + (-18.0 + 12.0 * b + 6.0 * c) * x * x
            + (6.0 - 2.0 * b))
            / 6.0
    } else if x < 2.0 {
        ((-b - 6.0 * c) * x * x * x
            + (6.0 * b + 30.0 * c) * x * x
            + (-12.0 * b - 48.0 * c) * x
            + (8.0 * b + 24.0 * c))
            / 6.0
    } else {
        0.0
    }
}

impl Axis {
    /// Bicubic filter like ffmpeg's `flags=bicubic` (see [`cubic`]): pixel centres aligned, the
    /// filter widened with the scale when shrinking (every source pixel counts, no aliasing),
    /// and taps past the edge folded onto the edge pixel. Sharper than bilinear: the two-step
    /// main -> canvas -> 384 path kept the small-dog scores of a one-step native resize only
    /// with a bicubic second step (apps/server/test/real/results-phase2b.md).
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // whole, clamped >= 0
    fn prepare(&mut self, src: u32, dst: u32) {
        if self.key == Some((src, dst)) {
            return;
        }
        let scale = f64::from(src) / f64::from(dst);
        // Kernel units per source pixel, and the reach of the kernel in source pixels.
        let unit = scale.max(1.0);
        let support = 2.0 * unit;
        let last = i64::from(src) - 1;
        self.stride = 2 * support.ceil() as usize + 1;
        self.spans.clear();
        self.weights.clear();
        for o in 0..dst {
            let centre = (f64::from(o) + 0.5) * scale - 0.5;
            // Every source index strictly inside the filter, edge clamped or not.
            let lo = (centre - support).floor() as i64 + 1;
            let hi = (centre + support).ceil() as i64 - 1;
            let first = lo.clamp(0, last);
            let taps = (hi.clamp(0, last) - first) as usize + 1;
            let start = self.weights.len();
            self.weights.resize(start + self.stride, 0.0);
            let mut sum = 0.0;
            for i in lo..=hi {
                let w = cubic((i as f64 - centre) / unit);
                sum += w;
                self.weights[start + (i.clamp(0, last) - first) as usize] += w as f32;
            }
            for w in &mut self.weights[start..start + taps] {
                *w = (f64::from(*w) / sum) as f32;
            }
            self.spans.push((first as usize, taps));
        }
        self.key = Some((src, dst));
    }

    fn tap(&self, o: usize) -> (usize, &[f32]) {
        let (first, taps) = self.spans[o];
        let start = o * self.stride;
        (first, &self.weights[start..start + taps])
    }
}

/// Crops and resizes rgb24 frames (bicubic, separable), reusing its weights and buffers: no
/// allocation once warm for one rectangle size.
#[derive(Debug, Clone, Default)]
pub struct Resampler {
    x: Axis,
    y: Axis,
    /// Horizontal pass output: `rect.h` rows of `out.0` pixels.
    rows: Vec<f32>,
    /// One output row of the vertical pass, before rounding.
    line: Vec<f32>,
}

impl Resampler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Cuts `rect` out of `src` and resizes it to `out` (width, height), stretching if the
    /// aspects differ, into `dst` (resized to `out.0 * out.1 * 3` rgb24 bytes).
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to 0..=255
    pub fn crop_resize(
        &mut self,
        src: &Rgb24Frame<'_>,
        rect: Rect,
        out: (u32, u32),
        dst: &mut Vec<u8>,
    ) -> Result<(), TilingError> {
        if !rect.fits(src.size()) {
            return Err(TilingError::RectOutside {
                rect,
                frame: src.size(),
            });
        }
        if out.0 == 0 || out.1 == 0 {
            return Err(TilingError::EmptyOutput(out));
        }
        self.x.prepare(rect.w, out.0);
        self.y.prepare(rect.h, out.1);
        let data = src.data();
        let src_stride = src.width() as usize * 3;
        let row_len = out.0 as usize * 3;

        self.rows.clear();
        self.rows.resize(rect.h as usize * row_len, 0.0);
        for (y, row) in self.rows.chunks_exact_mut(row_len).enumerate() {
            let base = (rect.y as usize + y) * src_stride + rect.x as usize * 3;
            for (ox, pixel) in row.as_chunks_mut::<3>().0.iter_mut().enumerate() {
                let (first, weights) = self.x.tap(ox);
                let mut acc = [0f32; 3];
                for (k, &w) in weights.iter().enumerate() {
                    let i = base + (first + k) * 3;
                    for (c, a) in acc.iter_mut().enumerate() {
                        *a += w * f32::from(data[i + c]);
                    }
                }
                *pixel = acc;
            }
        }

        dst.clear();
        dst.resize(rgb24_len(out.0, out.1), 0);
        self.line.resize(row_len, 0.0);
        for (oy, line) in dst.chunks_exact_mut(row_len).enumerate() {
            let (first, weights) = self.y.tap(oy);
            // Whole rows at a time, so the inner loop is contiguous (vectorised).
            self.line.fill(0.0);
            for (k, &w) in weights.iter().enumerate() {
                let row = &self.rows[(first + k) * row_len..][..row_len];
                for (acc, &v) in self.line.iter_mut().zip(row) {
                    *acc += w * v;
                }
            }
            for (v, &acc) in line.iter_mut().zip(&self.line) {
                *v = acc.round().clamp(0.0, 255.0) as u8;
            }
        }
        Ok(())
    }
}

/// [`Resampler::crop_resize`] into a new buffer, for one-off use.
pub fn crop_resize_rgb24(
    src: &Rgb24Frame<'_>,
    rect: Rect,
    out: (u32, u32),
) -> Result<Vec<u8>, TilingError> {
    let mut dst = Vec::new();
    Resampler::new().crop_resize(src, rect, out, &mut dst)?;
    Ok(dst)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_down_even_matches_python() {
        // int(round(v)) // 2 * 2, with round half to even.
        assert_eq!(round_down_even(704.000_000_000_1), 704);
        assert_eq!(round_down_even(396.000_000_000_06), 396);
        assert_eq!(round_down_even(416.67), 416);
        assert_eq!(round_down_even(406.5), 406);
        assert_eq!(round_down_even(407.5), 408);
        assert_eq!(round_down_even(0.0), 0);
    }

    #[test]
    fn axis_weights_sum_to_one_and_stay_in_range() {
        for (src, dst) in [
            (704, 384),
            (396, 384),
            (192, 384),
            (720, 384),
            (3, 1),
            (1, 5),
        ] {
            let mut axis = Axis::default();
            axis.prepare(src, dst);
            for o in 0..dst as usize {
                let (first, weights) = axis.tap(o);
                assert!(first + weights.len() <= src as usize, "{src}->{dst} at {o}");
                let sum: f32 = weights.iter().sum();
                assert!((sum - 1.0).abs() < 1e-5, "{src}->{dst} at {o}: {sum}");
            }
        }
    }

    #[test]
    fn interior_edges_of_the_main_tiles() {
        let grid = TileGrid::main();
        let edges: Vec<u8> = grid
            .tiles()
            .iter()
            .map(|t| t.interior_edges(grid.canvas()))
            .collect();
        assert_eq!(
            edges,
            [RIGHT | BOTTOM, LEFT | BOTTOM, RIGHT | TOP, LEFT | TOP]
        );
    }
}
