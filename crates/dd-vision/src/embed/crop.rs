//! The embedder's input: a track's box, letterboxed into a 224 x 224 square, and its JPEG.
//!
//! The box is widened by a margin, clamped to the frame, resized with the crate's bicubic
//! [`Resampler`] so its longer side is 224 (aspect kept) and centred on mean grey. The pad colour
//! is the `ImageNet` mean, which normalises to zero, so the padding carries no signal.

use image::ExtendedColorType;
use image::codecs::jpeg::JpegEncoder;

use super::{EMBED_INPUT_LEN, EMBED_SIZE, EmbedError, check_input};
use crate::detector::{BBox, Rgb24Frame};
use crate::tiling::{Rect, Resampler};

/// Letterbox padding: `ImageNet` mean x 255 (`preprocess::MEAN`), zero after normalisation.
pub const PAD_RGB: [u8; 3] = [124, 116, 104];
/// Margin added around the box on every side by default, as a fraction of its width / height.
pub const DEFAULT_MARGIN: f32 = 0.05;
/// A box within this fraction of a frame edge is cut off by it ([`CropGeom::touches_edge`]).
pub const EDGE_FRACTION: f32 = 0.01;
/// Pixel coordinates this close to a whole number count as whole.
const SNAP: f32 = 1e-3;
/// JPEG quality of stored crops (~10 KB for 224 x 224).
pub const JPEG_QUALITY: u8 = 85;

/// The box as the frame saw it, for the scheduler's quality rules and `track.embedding`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CropGeom {
    /// Width of the box (without the margin) in frame pixels, clamped to the frame.
    pub px_w: u32,
    /// Height of the box (without the margin) in frame pixels, clamped to the frame.
    pub px_h: u32,
    /// The box is within [`EDGE_FRACTION`] of a frame edge: probably cut off, a poor crop.
    pub touches_edge: bool,
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to 0..=len
fn px(v: f32, len: u32) -> u32 {
    (v.max(0.0) as u32).min(len)
}

/// Cuts `bbox` (normalised to `frame`) widened by `margin` x its size on every side out of
/// `frame`, clamped to it, and letterboxes it into `out` ([`EMBED_SIZE`]² rgb24): resized so the
/// longer side is [`EMBED_SIZE`] (bicubic, like the tile and crop passes), centred, the rest
/// [`PAD_RGB`]. Small boxes are scaled up. Fails when `out` has the wrong length or the box has
/// no pixels in the frame.
pub fn letterbox(
    frame: &Rgb24Frame<'_>,
    bbox: BBox,
    margin: f32,
    out: &mut [u8],
    rs: &mut Resampler,
) -> Result<CropGeom, EmbedError> {
    check_input(out)?;
    let (fw, fh) = frame.size();
    let (fwf, fhf) = (fw as f32, fh as f32);
    let empty = || EmbedError::EmptyCrop(bbox.to_array());
    if !(bbox.x.is_finite() && bbox.y.is_finite() && bbox.w.is_finite() && bbox.h.is_finite()) {
        return Err(empty());
    }

    let inside = bbox.clamped();
    let geom = CropGeom {
        px_w: px((inside.x1() * fwf).round(), fw) - px((inside.x * fwf).round(), fw),
        px_h: px((inside.y1() * fhf).round(), fh) - px((inside.y * fhf).round(), fh),
        touches_edge: bbox.x <= EDGE_FRACTION
            || bbox.y <= EDGE_FRACTION
            || bbox.x1() >= 1.0 - EDGE_FRACTION
            || bbox.y1() >= 1.0 - EDGE_FRACTION,
    };

    let margin = margin.max(0.0);
    let (mx, my) = (bbox.w.max(0.0) * margin, bbox.h.max(0.0) * margin);
    // Outward to whole pixels, ignoring float noise (100 / 640 * 640 is not quite 100).
    let x0 = px(((bbox.x - mx) * fwf + SNAP).floor(), fw);
    let y0 = px(((bbox.y - my) * fhf + SNAP).floor(), fh);
    let x1 = px(((bbox.x1() + mx) * fwf - SNAP).ceil(), fw);
    let y1 = px(((bbox.y1() + my) * fhf - SNAP).ceil(), fh);
    if x1 <= x0 || y1 <= y0 {
        return Err(empty());
    }
    let rect = Rect::new(x0, y0, x1 - x0, y1 - y0);

    let side = EMBED_SIZE;
    let long = rect.w.max(rect.h);
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // 1..=side
    let fit = |len: u32| -> u32 {
        ((f64::from(len) * f64::from(side) / f64::from(long)).round() as u32).clamp(1, side)
    };
    let (rw, rh) = (fit(rect.w), fit(rect.h));
    let mut resized = Vec::with_capacity(rw as usize * rh as usize * 3);
    rs.crop_resize(frame, rect, (rw, rh), &mut resized)
        .map_err(|_| empty())?;

    for p in out.as_chunks_mut::<3>().0 {
        *p = PAD_RGB;
    }
    let (ox, oy) = ((side - rw) / 2, (side - rh) / 2);
    let row = rw as usize * 3;
    let stride = side as usize * 3;
    for (y, src) in resized.chunks_exact(row).enumerate() {
        let start = (oy as usize + y) * stride + ox as usize * 3;
        out[start..start + row].copy_from_slice(src);
    }
    Ok(geom)
}

/// A letterboxed crop ([`EMBED_SIZE`]² rgb24) as a baseline JPEG of `quality` (1..=100).
pub fn encode_jpeg(rgb: &[u8], quality: u8) -> Result<Vec<u8>, EmbedError> {
    check_input(rgb)?;
    let mut buf = Vec::with_capacity(EMBED_INPUT_LEN / 8);
    JpegEncoder::new_with_quality(&mut buf, quality.clamp(1, 100))
        .encode(rgb, EMBED_SIZE, EMBED_SIZE, ExtendedColorType::Rgb8)
        .map_err(|e| EmbedError::Jpeg(e.to_string()))?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pad_is_the_imagenet_mean() {
        for (c, &p) in PAD_RGB.iter().enumerate() {
            let mean = crate::preprocess::MEAN[c] * 255.0;
            assert!((f32::from(p) - mean).abs() <= 0.5, "{c}: {p} vs {mean}");
        }
    }

    #[test]
    fn px_clamps() {
        assert_eq!(px(-3.0, 10), 0);
        assert_eq!(px(4.0, 10), 4);
        assert_eq!(px(40.0, 10), 10);
        assert_eq!(px(f32::NAN, 10), 0);
    }
}
