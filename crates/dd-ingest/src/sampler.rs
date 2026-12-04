//! Sampler: idle and active frame rates over the constant decode rate of the output.
//!
//! Every frame is decoded (keyframes are 2.5 s apart), so the rate is chosen after decode. On
//! the sub stream (10 fps decode), idle cameras forward `idle_fps` (default 5), and a camera
//! with a confirmed dog track forwards `active_fps` (default 10) until
//! [`DEFAULT_ACTIVE_HOLD_MS`] after the track ended. On the main canvas (5 fps decode), idle is
//! the tile rate and active the crop rate.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use serde::{Deserialize, Serialize};

use crate::frame::SUB_OUTPUT;

/// How long the active rate holds after the last dog track ended.
pub const DEFAULT_ACTIVE_HOLD_MS: i64 = 5_000;

/// Rates are in thousandths of a frame per second (mfps), so 2.5 and 0.5 fps are exact.
fn decode_mfps(decode_fps: u32) -> u32 {
    decode_fps.max(1).saturating_mul(1000)
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SamplerConfig {
    /// Forwarded rate without a dog track, in (0, decode fps]; the design allows 2, 2.5, 5 or
    /// 10 on the sub and 0.5, 1 or 2 (tiles) on the main canvas.
    pub idle_fps: f64,
    /// Forwarded rate while a dog track is active, in [`idle_fps`, decode fps].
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
    /// Validates the rates against the sub stream's decode rate.
    pub fn validate(&self) -> Result<(), SamplerConfigError> {
        self.validate_for(SUB_OUTPUT.decode_fps)
    }

    /// Validates the rates against `decode_fps`, the most the sampler can forward.
    pub fn validate_for(&self, decode_fps: u32) -> Result<(), SamplerConfigError> {
        let max = f64::from(decode_fps);
        let ok = self.idle_fps > 0.0 && self.idle_fps <= self.active_fps && self.active_fps <= max;
        if ok {
            Ok(())
        } else {
            Err(SamplerConfigError {
                idle: self.idle_fps,
                active: self.active_fps,
                max: decode_fps,
            })
        }
    }
}

/// fps -> mfps, clamped to [1 mfps, `max_mfps`]; NaN becomes `max_mfps`.
fn to_mfps(fps: f64, max_mfps: u32) -> u32 {
    if fps.is_nan() {
        return max_mfps;
    }
    let max = f64::from(max_mfps);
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

/// Per-run frame selector of one camera output (runs on the reader thread).
#[derive(Debug, Clone)]
pub struct Sampler {
    decode_mfps: u32,
    idle_mfps: u32,
    active_mfps: u32,
    acc: u32,
    was_active: bool,
}

impl Sampler {
    /// A selector over frames decoded at `decode_fps`. Out-of-range rates are clamped; validate
    /// the config first to report them.
    pub fn new(config: SamplerConfig, decode_fps: u32) -> Self {
        let max = decode_mfps(decode_fps);
        let idle_mfps = to_mfps(config.idle_fps, max);
        let active_mfps = to_mfps(config.active_fps, max).max(idle_mfps);
        Self {
            decode_mfps: max,
            idle_mfps,
            active_mfps,
            // The first frame of a run is always forwarded.
            acc: max - idle_mfps,
            was_active: false,
        }
    }

    /// Whether the next decoded frame is forwarded. Switching to active forwards immediately.
    pub fn forward(&mut self, active: bool) -> bool {
        if active && !self.was_active {
            self.acc = self.decode_mfps;
        } else {
            self.acc += if active {
                self.active_mfps
            } else {
                self.idle_mfps
            };
        }
        self.was_active = active;
        if self.acc >= self.decode_mfps {
            self.acc -= self.decode_mfps;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUB_FPS: u32 = SUB_OUTPUT.decode_fps;
    const MAIN_FPS: u32 = crate::frame::MAIN_CANVAS.decode_fps;

    fn pattern(fps: f64, n: usize) -> Vec<bool> {
        let mut s = Sampler::new(
            SamplerConfig {
                idle_fps: fps,
                active_fps: 10.0,
            },
            SUB_FPS,
        );
        (0..n).map(|_| s.forward(false)).collect()
    }

    fn main_sampler(tile_fps: f64, crop_fps: f64) -> Sampler {
        Sampler::new(
            SamplerConfig {
                idle_fps: tile_fps,
                active_fps: crop_fps,
            },
            MAIN_FPS,
        )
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
    fn main_canvas_tile_and_crop_rates() {
        // Decode 5 fps: tiles at 1 fps are every 5th frame, starting with the first.
        let mut s = main_sampler(1.0, 5.0);
        let idle: Vec<bool> = (0..10).map(|_| s.forward(false)).collect();
        let every_fifth: Vec<bool> = (0..10).map(|n| n % 5 == 0).collect();
        assert_eq!(idle, every_fifth);
        // Crops at 5 fps forward every frame.
        assert!((0..25).all(|_| s.forward(true)));
        let rate = |tile: f64| {
            let mut s = main_sampler(tile, 5.0);
            (0..50).filter(|_| s.forward(false)).count()
        };
        // 10 s of decode: 0.5, 1 and 2 fps.
        assert_eq!((rate(0.5), rate(1.0), rate(2.0)), (5, 10, 20));
        let mut s = main_sampler(1.0, 2.5);
        assert_eq!((0..50).filter(|_| s.forward(true)).count(), 25);
    }

    #[test]
    fn main_canvas_validation_uses_its_decode_rate() {
        let crops = |active_fps| SamplerConfig {
            idle_fps: 1.0,
            active_fps,
        };
        assert!(crops(5.0).validate_for(MAIN_FPS).is_ok());
        assert!(crops(2.5).validate_for(MAIN_FPS).is_ok());
        let err = crops(10.0).validate_for(MAIN_FPS).unwrap_err();
        assert_eq!(err.max, 5);
        // The sub keeps its 10 fps ceiling.
        assert!(crops(10.0).validate().is_ok());
        // Clamped to the decode rate rather than panicking.
        let mut s = main_sampler(1.0, 10.0);
        assert_eq!((0..10).filter(|_| s.forward(true)).count(), 10);
    }

    #[test]
    fn active_forwards_every_frame_and_switches_immediately() {
        let mut s = Sampler::new(SamplerConfig::default(), SUB_FPS);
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
