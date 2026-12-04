//! Wall-clock frame timestamps: anchor + `frame_num / fps`, re-anchored when ffmpeg restarts.
//!
//! The anchor is the minimum of `arrival_ms - frame_num / fps` over the last [`ANCHOR_WINDOW`]
//! frames: the lowest-latency estimate, which absorbs pipe jitter and ffmpeg's start-up burst
//! and follows slow drift within a few seconds.

use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

/// Frames the anchor minimum is taken over (5 s at 10 fps).
pub const ANCHOR_WINDOW: usize = 50;

/// Current wall-clock time, UTC ms.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Timestamps of one ffmpeg run. Create a new one (or [`FrameClock::reset`]) per run.
#[derive(Debug, Clone)]
pub struct FrameClock {
    fps: i64,
    offsets: VecDeque<i64>,
    last_ts: Option<i64>,
}

impl FrameClock {
    pub fn new(fps: u32) -> Self {
        Self {
            fps: i64::from(fps.max(1)),
            offsets: VecDeque::with_capacity(ANCHOR_WINDOW),
            last_ts: None,
        }
    }

    /// Forget the anchor (ffmpeg restarted: frame numbers start again from 0).
    pub fn reset(&mut self) {
        self.offsets.clear();
        self.last_ts = None;
    }

    /// Nominal time of `frame_num` since the first frame of the run, ms.
    fn nominal_ms(&self, frame_num: u64) -> i64 {
        i64::try_from(frame_num)
            .unwrap_or(i64::MAX)
            .saturating_mul(1000)
            / self.fps
    }

    /// Timestamp (UTC ms) of frame `frame_num` that arrived at `arrival_ms`. Strictly increasing
    /// within a run.
    pub fn timestamp(&mut self, frame_num: u64, arrival_ms: i64) -> i64 {
        let nominal = self.nominal_ms(frame_num);
        if self.offsets.len() == ANCHOR_WINDOW {
            self.offsets.pop_front();
        }
        self.offsets.push_back(arrival_ms.saturating_sub(nominal));
        let anchor = self.offsets.iter().copied().min().unwrap_or(arrival_ms);
        let mut ts = anchor.saturating_add(nominal);
        if let Some(last) = self.last_ts
            && ts <= last
        {
            ts = last + 1;
        }
        self.last_ts = Some(ts);
        ts
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steady_frames_keep_their_nominal_spacing() {
        let mut c = FrameClock::new(10);
        let base = 1_700_000_000_000;
        for n in 0..20u64 {
            let n_ms = i64::try_from(n).unwrap() * 100;
            assert_eq!(c.timestamp(n, base + n_ms + 3), base + 3 + n_ms);
        }
    }

    #[test]
    fn jitter_is_absorbed_by_the_minimum() {
        let mut c = FrameClock::new(10);
        let base = 1_000_000;
        assert_eq!(c.timestamp(0, base + 40), base + 40);
        // Frame 1 arrives early relative to frame 0: the anchor moves down to it.
        assert_eq!(c.timestamp(1, base + 110), base + 110);
        // Late arrivals do not move the anchor.
        assert_eq!(c.timestamp(2, base + 290), base + 10 + 200);
        assert_eq!(c.timestamp(3, base + 330), base + 10 + 300);
    }

    #[test]
    fn startup_burst_is_backdated() {
        // ffmpeg buffers at start and then writes 5 frames at once.
        let mut c = FrameClock::new(10);
        let ts: Vec<i64> = (0..5).map(|n| c.timestamp(n, 5_000)).collect();
        assert_eq!(ts, vec![5_000, 5_001, 5_002, 5_003, 5_004]);
        // Steady frames afterwards: the anchor is now 4_600, so frame 5 is at 5_100.
        assert_eq!(c.timestamp(5, 5_100), 5_100);
        assert_eq!(c.timestamp(6, 5_200), 5_200);
    }

    #[test]
    fn old_offsets_leave_the_window() {
        let mut c = FrameClock::new(10);
        c.timestamp(0, 0); // offset 0
        // Afterwards every frame arrives 1 s late (offset 1000) for more than the window.
        let window = u64::try_from(ANCHOR_WINDOW).unwrap();
        for n in 1..=window {
            c.timestamp(n, i64::try_from(n).unwrap() * 100 + 1000);
        }
        let n = window + 1;
        let n_ms = i64::try_from(n).unwrap() * 100;
        assert_eq!(c.timestamp(n, n_ms + 1000), n_ms + 1000);
    }

    #[test]
    fn reset_reanchors_and_now_is_sane() {
        let mut c = FrameClock::new(10);
        c.timestamp(0, 10_000);
        c.timestamp(1, 10_100);
        c.reset();
        assert_eq!(c.timestamp(0, 50_000), 50_000);
        assert!(now_ms() > 1_700_000_000_000);
    }
}
