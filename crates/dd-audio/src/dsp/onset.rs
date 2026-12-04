//! Onset detector used to count individual barks inside an episode.

use std::collections::VecDeque;

use super::MelFrame;
use super::gate::FloorTracker;

const SMOOTH: usize = 3;
const LOOKBACK: usize = 10;
const RISE_DB: f32 = 9.0;
const FLOOR_MARGIN_DB: f32 = 12.0;
const REFRACTORY: u32 = 15;

pub struct OnsetDetector {
    recent: VecDeque<f32>,
    env_hist: VecDeque<f32>,
    floor: FloorTracker,
    cooldown: u32,
}

impl Default for OnsetDetector {
    fn default() -> Self {
        Self::new()
    }
}

impl OnsetDetector {
    pub fn new() -> Self {
        Self {
            recent: VecDeque::with_capacity(SMOOTH),
            env_hist: VecDeque::with_capacity(LOOKBACK),
            floor: FloorTracker::new(),
            cooldown: 0,
        }
    }

    /// Returns true when an onset fires at this frame.
    pub fn push(&mut self, f: &MelFrame) -> bool {
        self.floor.observe(f);
        if self.recent.len() == SMOOTH {
            self.recent.pop_front();
        }
        self.recent.push_back(f.energy_db);
        let env = self.recent.iter().sum::<f32>() / self.recent.len() as f32;

        let base = self.env_hist.iter().copied().fold(f32::INFINITY, f32::min);
        if self.env_hist.len() == LOOKBACK {
            self.env_hist.pop_front();
        }
        self.env_hist.push_back(env);

        self.cooldown = self.cooldown.saturating_sub(1);
        if self.cooldown > 0 || !base.is_finite() {
            return false;
        }
        let fires = env >= base + RISE_DB && env >= self.floor.floor_db() + FLOOR_MARGIN_DB;
        if fires {
            self.cooldown = REFRACTORY;
        }
        fires
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::MEL_BANDS;

    fn run(det: &mut OnsetDetector, start: u64, frames: usize, db: f32) -> usize {
        (0..frames)
            .filter(|i| {
                let f = MelFrame {
                    index: start + *i as u64,
                    log_mel: [0.0; MEL_BANDS],
                    energy_db: db,
                    flux: 0.0,
                };
                det.push(&f)
            })
            .count()
    }

    #[test]
    fn counts_bursts_200ms_apart_exactly() {
        let mut det = OnsetDetector::new();
        let mut idx = 0;
        let mut total = 0;
        total += run(&mut det, idx, 300, -75.0);
        idx += 300;
        assert_eq!(total, 0);
        for _ in 0..5 {
            total += run(&mut det, idx, 10, -20.0); // 100 ms burst
            idx += 10;
            total += run(&mut det, idx, 20, -75.0); // 200 ms gap
            idx += 20;
        }
        assert_eq!(total, 5);
    }

    #[test]
    fn steady_noise_never_fires_and_reset_clears() {
        let mut det = OnsetDetector::new();
        assert_eq!(run(&mut det, 0, 1_000, -40.0), 0);
        run(&mut det, 0, 300, -75.0);
        assert_eq!(run(&mut det, 0, 10, -20.0), 1);
        det.reset();
        assert!(!det.push(&MelFrame {
            index: 0,
            log_mel: [0.0; MEL_BANDS],
            energy_db: -20.0,
            flux: 0.0
        }));
    }
}
