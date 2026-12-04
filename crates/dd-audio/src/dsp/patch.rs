//! Groups frames into 96-frame patches with a 48-frame hop.

use std::collections::VecDeque;

use super::{MEL_BANDS, MelFrame, PATCH_FRAMES, PATCH_HOP};

/// One `YAMNet` input patch (0.96 s).
#[derive(Debug, Clone)]
pub struct Patch {
    /// Frame index of the first frame (patch k starts at frame k * 48).
    pub first_frame: u64,
    /// `96 * 64` row-major `[frame][band]`.
    pub data: Box<[f32]>,
    pub max_energy_db: f32,
    pub max_flux: f32,
}

struct Slot {
    log_mel: [f32; MEL_BANDS],
    energy_db: f32,
    flux: f32,
}

#[derive(Default)]
pub struct Patcher {
    window: VecDeque<Slot>,
    seen: u64,
}

impl Patcher {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds one frame; returns a patch when this frame completes one.
    pub fn push(&mut self, f: &MelFrame) -> Option<Patch> {
        if self.window.len() == PATCH_FRAMES {
            self.window.pop_front();
        }
        self.window.push_back(Slot {
            log_mel: f.log_mel,
            energy_db: f.energy_db,
            flux: f.flux,
        });
        self.seen += 1;
        let full = PATCH_FRAMES as u64;
        if self.seen < full || !(self.seen - full).is_multiple_of(PATCH_HOP as u64) {
            return None;
        }
        let mut data = Vec::with_capacity(PATCH_FRAMES * MEL_BANDS);
        let mut max_energy_db = f32::NEG_INFINITY;
        let mut max_flux = 0.0f32;
        for s in &self.window {
            data.extend_from_slice(&s.log_mel);
            max_energy_db = max_energy_db.max(s.energy_db);
            max_flux = max_flux.max(s.flux);
        }
        Some(Patch {
            first_frame: f.index + 1 - full,
            data: data.into_boxed_slice(),
            max_energy_db,
            max_flux,
        })
    }

    pub fn reset(&mut self) {
        self.window.clear();
        self.seen = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(i: u64, e: f32) -> MelFrame {
        MelFrame {
            index: i,
            log_mel: [i as f32; MEL_BANDS],
            energy_db: e,
            flux: i as f32,
        }
    }

    #[test]
    fn emits_every_48_frames_after_96() {
        let mut p = Patcher::new();
        let mut firsts = Vec::new();
        for i in 0..250 {
            if let Some(patch) = p.push(&frame(i, -60.0 + i as f32 * 0.1)) {
                assert_eq!(patch.data.len(), 96 * 64);
                assert_eq!(patch.data[0], patch.first_frame as f32);
                firsts.push(patch.first_frame);
            }
        }
        assert_eq!(firsts, vec![0, 48, 96, 144]);
    }

    #[test]
    fn maxima_and_reset() {
        let mut p = Patcher::new();
        let mut got = None;
        for i in 0..96 {
            got = p.push(&frame(i, if i == 40 { -10.0 } else { -80.0 }));
        }
        let patch = got.unwrap();
        assert_eq!(patch.max_energy_db, -10.0);
        assert_eq!(patch.max_flux, 95.0);
        p.reset();
        for i in 0..95 {
            assert!(p.push(&frame(i, -80.0)).is_none());
        }
        assert!(p.push(&frame(95, -80.0)).is_some());
    }
}
