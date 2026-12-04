//! Reader thread: drains ffmpeg stdout continuously into the mailbox.
//!
//! Every decoded frame is read (never stalling ffmpeg, and through it go2rtc's consumer), time
//! stamped, counted and offered to the sampler; forwarded frames go into the camera's
//! latest-frame mailbox.

use std::io::{self, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

use crate::args::DECODE_FPS;
use crate::clock::{FrameClock, now_ms};
use crate::frame::{FRAME_BYTES, FRAME_HEIGHT, FRAME_WIDTH, Frame, Mailbox};
use crate::sampler::{Sampler, SamplerConfig, SamplerControl};

/// Counters of one camera, shared by its reader, its supervisor and the daemon's health report.
#[derive(Debug)]
pub struct IngestStats {
    /// Frames read from ffmpeg (10 fps while the stream is up).
    pub frames_decoded: AtomicU64,
    /// Frames the sampler put into the mailbox.
    pub frames_forwarded: AtomicU64,
    /// Unplanned ffmpeg run ends (exit, stall, read failure, spawn failure).
    pub decode_restarts: AtomicU64,
    /// Timestamp of the last decoded frame, UTC ms (`i64::MIN` before the first).
    pub last_frame_ms: AtomicI64,
}

impl Default for IngestStats {
    fn default() -> Self {
        Self {
            frames_decoded: AtomicU64::new(0),
            frames_forwarded: AtomicU64::new(0),
            decode_restarts: AtomicU64::new(0),
            last_frame_ms: AtomicI64::new(i64::MIN),
        }
    }
}

/// A copy of the counters plus the mailbox drops.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct StatsSnapshot {
    pub frames_decoded: u64,
    pub frames_forwarded: u64,
    /// Forwarded frames replaced in the mailbox before inference took them.
    pub frames_dropped: u64,
    pub decode_restarts: u64,
    pub last_frame_ms: Option<i64>,
}

impl IngestStats {
    pub fn snapshot(&self, mailbox: &Mailbox) -> StatsSnapshot {
        let last = self.last_frame_ms.load(Ordering::Relaxed);
        StatsSnapshot {
            frames_decoded: self.frames_decoded.load(Ordering::Relaxed),
            frames_forwarded: self.frames_forwarded.load(Ordering::Relaxed),
            frames_dropped: mailbox.dropped(),
            decode_restarts: self.decode_restarts.load(Ordering::Relaxed),
            last_frame_ms: (last != i64::MIN).then_some(last),
        }
    }
}

/// Everything one run's reader needs.
pub struct FrameReader {
    run: u64,
    clock: FrameClock,
    sampler: Sampler,
    control: Arc<SamplerControl>,
    mailbox: Arc<Mailbox>,
    stats: Arc<IngestStats>,
    now: fn() -> i64,
}

impl FrameReader {
    pub fn new(
        run: u64,
        sampler: SamplerConfig,
        control: Arc<SamplerControl>,
        mailbox: Arc<Mailbox>,
        stats: Arc<IngestStats>,
    ) -> Self {
        Self {
            run,
            clock: FrameClock::new(DECODE_FPS),
            sampler: Sampler::new(sampler),
            control,
            mailbox,
            stats,
            now: now_ms,
        }
    }

    /// Replaces the wall clock (tests).
    #[must_use]
    pub fn with_now(mut self, now: fn() -> i64) -> Self {
        self.now = now;
        self
    }

    /// Reads 384x384 rgb24 frames until EOF (ffmpeg exited or was killed). Returns the number of
    /// frames read; a partial last frame is discarded.
    pub fn run<R: Read>(&mut self, mut src: R) -> io::Result<u64> {
        let mut frame_num: u64 = 0;
        loop {
            let mut data = vec![0u8; FRAME_BYTES];
            match src.read_exact(&mut data) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(frame_num),
                Err(e) => return Err(e),
            }
            let ts_ms = self.clock.timestamp(frame_num, (self.now)());
            self.stats.frames_decoded.fetch_add(1, Ordering::Relaxed);
            self.stats.last_frame_ms.store(ts_ms, Ordering::Relaxed);
            if self.sampler.forward(self.control.is_active(ts_ms)) {
                self.stats.frames_forwarded.fetch_add(1, Ordering::Relaxed);
                self.mailbox.put(Frame {
                    run: self.run,
                    frame_num,
                    ts_ms,
                    width: FRAME_WIDTH,
                    height: FRAME_HEIGHT,
                    data,
                });
            }
            frame_num += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn fixed_now() -> i64 {
        1_000_000
    }

    #[test]
    fn reads_whole_frames_samples_and_counts() {
        let mut bytes = Vec::new();
        for n in 0..6u8 {
            bytes.extend(std::iter::repeat_n(n, FRAME_BYTES));
        }
        bytes.extend([9u8; 100]); // torn last frame
        let mailbox = Arc::new(Mailbox::new());
        let stats = Arc::new(IngestStats::default());
        let control = Arc::new(SamplerControl::default());
        let mut r = FrameReader::new(
            3,
            SamplerConfig::default(),
            control,
            Arc::clone(&mailbox),
            Arc::clone(&stats),
        )
        .with_now(fixed_now);
        assert_eq!(r.run(Cursor::new(bytes)).unwrap(), 6);
        let s = stats.snapshot(&mailbox);
        assert_eq!(s.frames_decoded, 6);
        // 5 fps of 10: frames 0, 2, 4; nobody took them, so two were replaced.
        assert_eq!(s.frames_forwarded, 3);
        assert_eq!(s.frames_dropped, 2);
        let f = mailbox.take().unwrap();
        assert_eq!((f.run, f.frame_num, f.width, f.height), (3, 4, 384, 384));
        assert!(f.data.iter().all(|b| *b == 4));
        // All six arrived at once: the anchor follows the burst, timestamps stay increasing.
        assert_eq!(f.ts_ms, 1_000_004);
        assert_eq!(s.last_frame_ms, Some(1_000_005));
    }

    #[test]
    fn active_control_forwards_every_frame() {
        let mailbox = Arc::new(Mailbox::new());
        let stats = Arc::new(IngestStats::default());
        let control = Arc::new(SamplerControl::default());
        control.set_dog_active(true, 0);
        let bytes = vec![0u8; FRAME_BYTES * 4];
        FrameReader::new(
            1,
            SamplerConfig::default(),
            control,
            Arc::clone(&mailbox),
            Arc::clone(&stats),
        )
        .run(Cursor::new(bytes))
        .unwrap();
        assert_eq!(stats.snapshot(&mailbox).frames_forwarded, 4);
    }

    #[test]
    fn empty_stream_has_no_last_frame() {
        let mailbox = Mailbox::new();
        assert_eq!(
            IngestStats::default().snapshot(&mailbox).last_frame_ms,
            None
        );
    }
}
