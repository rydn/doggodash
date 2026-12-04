//! Day or IR night: the cameras switch to greyscale with IR light at night, and embeddings of
//! the same dog differ a lot between the two, so the gallery keeps them apart.
//!
//! A frame is IR when it has (almost) no colour: the mean chroma, `max(r, g, b) - min(r, g, b)`
//! over a sparse grid of pixels, is below [`IR_CHROMA_MAX`]. A grey frame through yuv420p and
//! video compression keeps a chroma of 1-3; even a dull, overcast day scene has 10 or more.

use serde::{Deserialize, Serialize};

use crate::detector::Rgb24Frame;

/// Mean chroma (0..255) under which a frame counts as IR.
pub const IR_CHROMA_MAX: f64 = 6.0;
/// Every `GRID_STEP`-th pixel of every `GRID_STEP`-th row is sampled.
pub const GRID_STEP: usize = 8;

/// The lighting of a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lighting {
    Day,
    Ir,
}

/// Mean `max(r, g, b) - min(r, g, b)` over every [`GRID_STEP`]-th pixel of every
/// [`GRID_STEP`]-th row (0 for an empty frame).
pub fn mean_chroma(frame: &Rgb24Frame<'_>) -> f64 {
    let (w, h) = (frame.width() as usize, frame.height() as usize);
    let data = frame.data();
    let (mut sum, mut n) = (0u64, 0u64);
    for y in (0..h).step_by(GRID_STEP) {
        let row = &data[y * w * 3..(y + 1) * w * 3];
        for p in row.as_chunks::<3>().0.iter().step_by(GRID_STEP) {
            let (lo, hi) = (p[0].min(p[1]).min(p[2]), p[0].max(p[1]).max(p[2]));
            sum += u64::from(hi - lo);
            n += 1;
        }
    }
    if n == 0 { 0.0 } else { sum as f64 / n as f64 }
}

/// [`Lighting::Ir`] when the frame's [`mean_chroma`] is below [`IR_CHROMA_MAX`].
pub fn lighting(frame: &Rgb24Frame<'_>) -> Lighting {
    if mean_chroma(frame) < IR_CHROMA_MAX {
        Lighting::Ir
    } else {
        Lighting::Day
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialises_lowercase() {
        assert_eq!(serde_json::to_string(&Lighting::Ir).unwrap(), "\"ir\"");
        assert_eq!(
            serde_json::from_str::<Lighting>("\"day\"").unwrap(),
            Lighting::Day
        );
    }

    #[test]
    fn empty_frame_is_ir() {
        let frame = Rgb24Frame::new(0, 0, &[]).unwrap();
        assert!(mean_chroma(&frame).abs() < f64::EPSILON);
        assert_eq!(lighting(&frame), Lighting::Ir);
    }
}
