//! Energy and spectral-flux gate that decides whether a patch is worth running inference on.

use std::collections::VecDeque;

use super::{ENERGY_FLOOR_DB, MelFrame, Patch};

const BLOCK_FRAMES: usize = 10;
const BLOCKS: usize = 600;
const FLUX_FRAMES: usize = BLOCK_FRAMES * BLOCKS;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GateParams {
    /// Absolute energy threshold in dBFS.
    pub gate_dbfs: f32,
    /// Margin above the 60 s noise floor.
    pub floor_margin_db: f32,
    /// Flux multiple of the 60 s median that also opens the gate.
    pub flux_k: f32,
}

impl Default for GateParams {
    fn default() -> Self {
        Self {
            gate_dbfs: -50.0,
            floor_margin_db: 10.0,
            flux_k: 4.0,
        }
    }
}

/// Rolling noise floor (10th percentile of 100 ms block minima over 60 s) and median flux.
pub(crate) struct FloorTracker {
    blocks: VecDeque<f32>,
    cur_min: f32,
    cur_n: usize,
    flux: VecDeque<f32>,
    floor_db: f32,
    median_flux: f32,
}

impl FloorTracker {
    pub(crate) fn new() -> Self {
        Self {
            blocks: VecDeque::with_capacity(BLOCKS),
            cur_min: f32::INFINITY,
            cur_n: 0,
            flux: VecDeque::with_capacity(FLUX_FRAMES),
            floor_db: ENERGY_FLOOR_DB,
            median_flux: 0.0,
        }
    }

    pub(crate) fn observe(&mut self, f: &MelFrame) {
        if self.flux.len() == FLUX_FRAMES {
            self.flux.pop_front();
        }
        self.flux.push_back(f.flux);
        self.cur_min = self.cur_min.min(f.energy_db);
        self.cur_n += 1;
        if self.cur_n < BLOCK_FRAMES {
            return;
        }
        if self.blocks.len() == BLOCKS {
            self.blocks.pop_front();
        }
        self.blocks.push_back(self.cur_min);
        self.cur_min = f32::INFINITY;
        self.cur_n = 0;

        let mut sorted: Vec<f32> = self.blocks.iter().copied().collect();
        sorted.sort_by(f32::total_cmp);
        self.floor_db = sorted[(sorted.len() - 1) / 10];
        let mut fl: Vec<f32> = self.flux.iter().copied().collect();
        let mid = fl.len() / 2;
        self.median_flux = *fl.select_nth_unstable_by(mid, f32::total_cmp).1;
    }

    pub(crate) fn floor_db(&self) -> f32 {
        self.floor_db
    }

    pub(crate) fn median_flux(&self) -> f32 {
        self.median_flux
    }
}

pub struct Gate {
    params: GateParams,
    tracker: FloorTracker,
}

impl Gate {
    pub fn new(params: GateParams) -> Self {
        Self {
            params,
            tracker: FloorTracker::new(),
        }
    }

    /// Feeds every frame (also those of gated patches) so the floor tracks the scene.
    pub fn observe(&mut self, f: &MelFrame) {
        self.tracker.observe(f);
    }

    pub fn open(&self, p: &Patch) -> bool {
        let p_ = &self.params;
        let energy_open = p.max_energy_db
            >= p_
                .gate_dbfs
                .max(self.tracker.floor_db() + p_.floor_margin_db);
        let median = self.tracker.median_flux();
        let flux_open = median > 0.0 && p.max_flux >= p_.flux_k * median;
        energy_open || flux_open
    }

    pub fn floor_db(&self) -> f32 {
        self.tracker.floor_db()
    }

    pub fn set_params(&mut self, p: GateParams) {
        self.params = p;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::MEL_BANDS;

    fn frame(i: u64, energy_db: f32, flux: f32) -> MelFrame {
        MelFrame {
            index: i,
            log_mel: [0.0; MEL_BANDS],
            energy_db,
            flux,
        }
    }

    fn patch(max_energy_db: f32, max_flux: f32) -> Patch {
        Patch {
            first_frame: 0,
            data: Box::new([]),
            max_energy_db,
            max_flux,
        }
    }

    #[test]
    fn floor_follows_quiet_blocks() {
        let mut g = Gate::new(GateParams::default());
        for i in 0..1_000 {
            g.observe(&frame(i, -70.0, 1.0));
        }
        assert!((g.floor_db() + 70.0).abs() < 1e-3);
    }

    #[test]
    fn energy_threshold_is_the_larger_of_absolute_and_floor() {
        let mut g = Gate::new(GateParams::default());
        for i in 0..1_000 {
            g.observe(&frame(i, -30.0, 1.0));
        }
        // Floor -30 + 10 = -20 dominates the absolute -50.
        assert!(!g.open(&patch(-25.0, 1.0)));
        assert!(g.open(&patch(-20.0, 1.0)));
        let mut q = Gate::new(GateParams::default());
        for i in 0..1_000 {
            q.observe(&frame(i, -90.0, 1.0));
        }
        assert!(!q.open(&patch(-55.0, 1.0)));
        assert!(q.open(&patch(-50.0, 1.0)));
    }

    #[test]
    fn flux_opens_a_quiet_patch_and_params_update() {
        let mut g = Gate::new(GateParams::default());
        assert!(!g.open(&patch(-100.0, 100.0)), "no flux baseline yet");
        for i in 0..1_000 {
            g.observe(&frame(i, -90.0, 2.0));
        }
        assert!(!g.open(&patch(-80.0, 7.9)));
        assert!(g.open(&patch(-80.0, 8.0)));
        g.set_params(GateParams {
            flux_k: 10.0,
            ..GateParams::default()
        });
        assert!(!g.open(&patch(-80.0, 8.0)));
    }
}
