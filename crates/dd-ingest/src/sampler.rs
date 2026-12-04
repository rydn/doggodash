//! Sampler: idle and active frame rates over the 10 fps decode.
//!
//! Every frame is decoded (keyframes are 2.5 s apart), so the rate is chosen after decode: idle
//! cameras forward `idle_fps` (default 5), and a camera with a confirmed dog track forwards
//! `active_fps` (default 10) until [`DEFAULT_ACTIVE_HOLD_MS`] after the track ended.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use serde::{Deserialize, Serialize};

use crate::args::DECODE_FPS;

/// How long the active rate holds after the last dog track ended.
pub const DEFAULT_ACTIVE_HOLD_MS: i64 = 5_000;

/// Rates in thousandths of a frame per second, so 2.5 fps is exact.
const DECODE_MFPS: u32 = DECODE_FPS * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SamplerConfig {
    /// Forwarded rate without a dog track, in (0, 10]; the design allows 2, 2.5, 5 or 10.
    pub idle_fps: f64,
    /// Forwarded rate while a dog track is active, in [`idle_fps`, 10].
    pub active_fps: f64,
}

impl Default for SamplerConfig {
    fn default() -> Self {
        Self {
            idle_fps: 5.0,
            active_fps: 10.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("sampler rates must satisfy 0 < idle_fps ({idle}) <= active_fps ({active}) <= {max}")]
pub struct SamplerConfigError {
    pub idle: f64,
    pub active: f64,
    pub max: u32,
}

impl SamplerConfig {
    pub fn validate(&self) -> Result<(), SamplerConfigError> {
        let max = f64::from(DECODE_FPS);
        let ok = self.idle_fps > 0.0 && self.idle_fps <= self.active_fps && self.active_fps <= max;
        if ok {
            Ok(())
        } else {
            Err(SamplerConfigError {
                idle: self.idle_fps,
                active: self.active_fps,
                max: DECODE_FPS,
            })
        }
    }
}

/// fps -> mfps, clamped to [1 mfps, decode rate]; NaN becomes the decode rate.
fn to_mfps(fps: f64) -> u32 {
    if fps.is_nan() {
        return DECODE_MFPS;
    }
    let max = f64::from(DECODE_MFPS);
    // In range after the clamp, so the cast cannot truncate or change sign.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let m = (fps * 1000.0).round().clamp(1.0, max) as u32;
    m
}

/// Shared between the inference thread (writer) and the camera's reader (reader).
#[derive(Debug)]
pub struct SamplerControl {
    active: AtomicBool,
    hold_until_ms: AtomicI64,
    hold_ms: i64,
}

impl Default for SamplerControl {
    fn default() -> Self {
        Self::new(DEFAULT_ACTIVE_HOLD_MS)
    }
}

impl SamplerControl {
    pub fn new(hold_ms: i64) -> Self {
        Self {
            active: AtomicBool::new(false),
            hold_until_ms: AtomicI64::new(i64::MIN),
            hold_ms,
        }
    }

    /// Whether the camera has a confirmed dog track, at `now_ms` (UTC ms). Call it as often as
    /// convenient (e.g. after every inferred frame); the hold starts when it changes to false.
    pub fn set_dog_active(&self, active: bool, now_ms: i64) {
        let was = self.active.swap(active, Ordering::AcqRel);
        if was && !active {
            self.hold_until_ms
                .store(now_ms.saturating_add(self.hold_ms), Ordering::Release);
        }
    }

    /// True while a dog track is active or within the hold after it ended.
    pub fn is_active(&self, at_ms: i64) -> bool {
        self.active.load(Ordering::Acquire) || at_ms < self.hold_until_ms.load(Ordering::Acquire)
    }
}

/// Per-run frame selector of one camera (runs on the reader thread).
#[derive(Debug, Clone)]
pub struct Sampler {
    idle_mfps: u32,
    active_mfps: u32,
    acc: u32,
    was_active: bool,
}

impl Sampler {
    /// Out-of-range rates are clamped; validate the config first to report them.
    pub fn new(config: SamplerConfig) -> Self {
        let idle_mfps = to_mfps(config.idle_fps);
        let active_mfps = to_mfps(config.active_fps).max(idle_mfps);
        Self {
            idle_mfps,
            active_mfps,
            // The first frame of a run is always forwarded.
            acc: DECODE_MFPS - idle_mfps,
            was_active: false,
        }
    }

    /// Whether the next decoded frame is forwarded. Switching to active forwards immediately.
    pub fn forward(&mut self, active: bool) -> bool {
        if active && !self.was_active {
            self.acc = DECODE_MFPS;
        } else {
            self.acc += if active {
                self.active_mfps
            } else {
                self.idle_mfps
            };
        }
        self.was_active = active;
        if self.acc >= DECODE_MFPS {
            self.acc -= DECODE_MFPS;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pattern(fps: f64, n: usize) -> Vec<bool> {
        let mut s = Sampler::new(SamplerConfig {
            idle_fps: fps,
            active_fps: 10.0,
        });
        (0..n).map(|_| s.forward(false)).collect()
    }

    fn count(fps: f64, n: usize) -> usize {
        pattern(fps, n).into_iter().filter(|f| *f).count()
    }

    #[test]
    fn idle_rates_over_ten_seconds() {
        assert_eq!(count(5.0, 100), 50);
        assert_eq!(count(2.5, 100), 25);
        assert_eq!(count(2.0, 100), 20);
        assert_eq!(count(10.0, 100), 100);
    }

    #[test]
    fn five_fps_is_every_second_frame_starting_with_the_first() {
        assert_eq!(pattern(5.0, 6), vec![true, false, true, false, true, false]);
        assert_eq!(
            pattern(2.5, 8),
            vec![true, false, false, false, true, false, false, false]
        );
    }

    #[test]
    fn active_forwards_every_frame_and_switches_immediately() {
        let mut s = Sampler::new(SamplerConfig::default());
        assert!(s.forward(false));
        // Idle would skip this one; becoming active forwards it.
        assert!(s.forward(true));
        assert!((0..20).all(|_| s.forward(true)));
        // Back to idle: 5 fps again.
        let idle: usize = (0..10).filter(|_| s.forward(false)).count();
        assert_eq!(idle, 5);
    }

    #[test]
    fn control_holds_active_after_the_track_ends() {
        let c = SamplerControl::new(5_000);
        assert!(!c.is_active(0));
        c.set_dog_active(true, 1_000);
        assert!(c.is_active(1_000));
        c.set_dog_active(false, 2_000);
        assert!(c.is_active(6_999));
        assert!(!c.is_active(7_000));
        // Repeating "inactive" does not extend the hold.
        c.set_dog_active(false, 6_000);
        assert!(!c.is_active(7_000));
    }

    #[test]
    fn config_validation_and_clamping() {
        assert!(SamplerConfig::default().validate().is_ok());
        let bad = SamplerConfig {
            idle_fps: 12.0,
            active_fps: 10.0,
        };
        assert!(bad.validate().is_err());
        assert!(
            SamplerConfig {
                idle_fps: 0.0,
                active_fps: 10.0
            }
            .validate()
            .is_err()
        );
        // Clamped rather than panicking.
        assert_eq!(count(50.0, 10), 10);
        assert_eq!(count(f64::NAN, 10), 10);
    }
}
