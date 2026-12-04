//! Wall-clock frame timestamps: anchor + `frame_num / fps`, re-anchored when ffmpeg restarts.
//!
//! The anchor is the minimum of `arrival_ms - frame_num / fps` over the frames of the last
//! [`ANCHOR_WINDOW_SECS`]: the lowest-latency estimate, which absorbs pipe jitter and ffmpeg's
//! start-up burst and follows slow drift within a few seconds.
//!
//! A frame is never stamped more than one frame interval ahead of its arrival, and the decoder
//! may not outrun `fps` for long: when ffmpeg fills a source timestamp jump with duplicates
//! (thousands of frames per second, task #97), the excess is dropped ([`FrameClock::timestamp`]
//! returns `None`) instead of being stamped into the future by the strictly-increasing rule.

use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

/// Seconds of frames the anchor minimum is taken over (50 frames at 10 fps, 25 at 5 fps).
pub const ANCHOR_WINDOW_SECS: u32 = 5;

/// Seconds of frames a burst may deliver at once before the rate cap drops frames (covers
/// ffmpeg's start-up burst).
pub const BURST_SECS: u32 = 2;

/// The sustained rate the cap lets through, as a multiple of the decode rate (room for catching
/// up after a short stall).
pub const MAX_RATE_FACTOR: i64 = 2;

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
    window: usize,
    offsets: VecDeque<i64>,
    last_ts: Option<i64>,
    /// Token bucket of the rate cap, in milli-frames.
    credit: i64,
    last_arrival: Option<i64>,
}

impl FrameClock {
    /// A clock for frames decoded at a constant `fps`.
    pub fn new(fps: u32) -> Self {
        let fps = fps.max(1);
        let window = usize::try_from(fps.saturating_mul(ANCHOR_WINDOW_SECS)).unwrap_or(usize::MAX);
        Self {
            fps: i64::from(fps),
            window,
            offsets: VecDeque::with_capacity(window),
            last_ts: None,
            credit: Self::burst_credit(i64::from(fps)),
            last_arrival: None,
        }
    }

    fn burst_credit(fps: i64) -> i64 {
        fps * i64::from(BURST_SECS) * 1000
    }

    /// Frames the anchor minimum is taken over.
    pub fn window(&self) -> usize {
        self.window
    }

    /// Forget the anchor (ffmpeg restarted: frame numbers start again from 0).
    pub fn reset(&mut self) {
        self.offsets.clear();
        self.last_ts = None;
        self.credit = Self::burst_credit(self.fps);
        self.last_arrival = None;
    }

    /// Nominal time of `frame_num` since the first frame of the run, ms.
    fn nominal_ms(&self, frame_num: u64) -> i64 {
        i64::try_from(frame_num)
            .unwrap_or(i64::MAX)
            .saturating_mul(1000)
            / self.fps
    }

    /// Timestamp (UTC ms) of frame `frame_num` that arrived at `arrival_ms`, strictly increasing
    /// within a run; `None` drops the frame: the decoder outran `fps` (more than [`BURST_SECS`]
    /// of frames at once, then over [`MAX_RATE_FACTOR`] x `fps`), or the frame would be stamped
    /// more than a frame interval ahead of its arrival. Every frame of the run must be passed,
    /// dropped or not: frame numbers are the clock.
    pub fn timestamp(&mut self, frame_num: u64, arrival_ms: i64) -> Option<i64> {
        let nominal = self.nominal_ms(frame_num);
        if self.offsets.len() >= self.window {
            self.offsets.pop_front();
        }
        self.offsets.push_back(arrival_ms.saturating_sub(nominal));
        let elapsed = self
            .last_arrival
            .map_or(0, |last| arrival_ms.saturating_sub(last).max(0));
        self.last_arrival = Some(arrival_ms.max(self.last_arrival.unwrap_or(i64::MIN)));
        self.credit = self
            .credit
            .saturating_add(elapsed.saturating_mul(self.fps * MAX_RATE_FACTOR))
            .min(Self::burst_credit(self.fps));
        if self.credit < 1000 {
            return None;
        }
        let anchor = self.offsets.iter().copied().min().unwrap_or(arrival_ms);
        let mut ts = anchor.saturating_add(nominal);
        if let Some(last) = self.last_ts
            && ts <= last
        {
            ts = last + 1;
        }
        if ts > arrival_ms.saturating_add(1000 / self.fps) {
            return None;
        }
        self.credit -= 1000;
        self.last_ts = Some(ts);
        Some(ts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl FrameClock {
        /// The timestamp of a frame the clock must not drop.
        fn ts(&mut self, frame_num: u64, arrival_ms: i64) -> i64 {
            self.timestamp(frame_num, arrival_ms)
                .unwrap_or_else(|| panic!("frame {frame_num} at {arrival_ms} dropped"))
        }
    }

    #[test]
    fn steady_frames_keep_their_nominal_spacing() {
        let mut c = FrameClock::new(10);
        let base = 1_700_000_000_000;
        for n in 0..20u64 {
            let n_ms = i64::try_from(n).unwrap() * 100;
            assert_eq!(c.ts(n, base + n_ms + 3), base + 3 + n_ms);
        }
    }

    #[test]
    fn jitter_is_absorbed_by_the_minimum() {
        let mut c = FrameClock::new(10);
        let base = 1_000_000;
        assert_eq!(c.ts(0, base + 40), base + 40);
        // Frame 1 arrives early relative to frame 0: the anchor moves down to it.
        assert_eq!(c.ts(1, base + 110), base + 110);
        // Late arrivals do not move the anchor.
        assert_eq!(c.ts(2, base + 290), base + 10 + 200);
        assert_eq!(c.ts(3, base + 330), base + 10 + 300);
    }

    #[test]
    fn startup_burst_is_backdated() {
        // ffmpeg buffers at start and then writes 5 frames at once.
        let mut c = FrameClock::new(10);
        let ts: Vec<i64> = (0..5).map(|n| c.ts(n, 5_000)).collect();
        assert_eq!(ts, vec![5_000, 5_001, 5_002, 5_003, 5_004]);
        // Steady frames afterwards: the anchor is now 4_600, so frame 5 is at 5_100.
        assert_eq!(c.ts(5, 5_100), 5_100);
        assert_eq!(c.ts(6, 5_200), 5_200);
    }

    #[test]
    fn old_offsets_leave_the_window() {
        for (fps, frame_ms) in [(10, 100), (5, 200)] {
            let mut c = FrameClock::new(fps);
            // Five seconds of frames at either rate.
            assert_eq!(
                c.window(),
                usize::try_from(fps * ANCHOR_WINDOW_SECS).unwrap()
            );
            c.ts(0, 0); // offset 0
            // Afterwards every frame arrives 1 s late (offset 1000) for more than the window.
            let window = u64::try_from(c.window()).unwrap();
            for n in 1..=window {
                c.ts(n, i64::try_from(n).unwrap() * frame_ms + 1000);
            }
            let n = window + 1;
            let n_ms = i64::try_from(n).unwrap() * frame_ms;
            assert_eq!(c.ts(n, n_ms + 1000), n_ms + 1000, "{fps} fps");
        }
    }

    #[test]
    fn five_fps_frames_are_200_ms_apart() {
        let mut c = FrameClock::new(5);
        let base = 1_700_000_000_000;
        // Jittery arrivals: the nominal 200 ms spacing holds.
        let arrivals = [0, 230, 410, 615, 800];
        let ts: Vec<i64> = arrivals
            .iter()
            .zip(0u64..)
            .map(|(a, n)| c.ts(n, base + a))
            .collect();
        let spacing: Vec<i64> = ts.windows(2).map(|w| w[1] - w[0]).collect();
        assert_eq!(spacing, vec![200, 200, 200, 200]);
    }

    #[test]
    fn reset_reanchors_and_now_is_sane() {
        let mut c = FrameClock::new(10);
        c.ts(0, 10_000);
        c.ts(1, 10_100);
        c.reset();
        assert_eq!(c.ts(0, 50_000), 50_000);
        assert!(now_ms() > 1_700_000_000_000);
    }

    #[test]
    fn duplicate_burst_is_dropped_not_stamped_into_the_future() {
        // go2rtc reopened the source under the session: ffmpeg's fps filter fills a PTS jump
        // with duplicates at ~10,000 frames/s for seconds (task #97).
        let mut c = FrameClock::new(10);
        let base = 1_700_000_000_000;
        let mut n = 0u64;
        for _ in 0..50 {
            assert!(
                c.timestamp(n, base + i64::try_from(n).unwrap() * 100)
                    .is_some()
            );
            n += 1;
        }
        let burst_start = base + 5_000;
        let mut kept = Vec::new();
        // 40 s of duplicates at 10 frames per ms.
        for i in 0..400_000i64 {
            let arrival = burst_start + i / 10;
            if let Some(ts) = c.timestamp(n, arrival) {
                assert!(ts <= arrival + 100, "{ts} stamped ahead of {arrival}");
                kept.push(ts);
            }
            n += 1;
        }
        // Start-up allowance plus at most twice the decode rate.
        assert!(kept.len() <= 20 + 2 * 10 * 40 + 1, "{} kept", kept.len());
        assert!(kept.len() >= 10 * 40, "{} kept", kept.len());
        assert!(kept.windows(2).all(|w| w[1] > w[0]));
        // Steady frames afterwards are at wall-clock time again.
        let after = burst_start + 40_000;
        for k in 1..=20i64 {
            let arrival = after + k * 100;
            let ts = c.ts(n, arrival);
            assert!(
                (arrival - 100..=arrival + 100).contains(&ts),
                "{ts} vs {arrival}"
            );
            n += 1;
        }
    }

    #[test]
    fn steady_rate_and_startup_burst_lose_nothing() {
        let mut c = FrameClock::new(5);
        // 10 frames (2 s at 5 fps) at once, then an hour at the nominal rate with jitter.
        for n in 0..10u64 {
            c.ts(n, 0);
        }
        for n in 10..18_000u64 {
            let jitter = i64::try_from(n % 7).unwrap() * 9;
            c.ts(n, i64::try_from(n).unwrap() * 200 + jitter);
        }
        // reset refills the burst allowance.
        c.reset();
        for n in 0..10u64 {
            c.ts(n, 10_000_000);
        }
    }
}
