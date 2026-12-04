//! Reader thread: drains ffmpeg stdout continuously into the mailbox.
//!
//! Every decoded frame is read (never stalling ffmpeg, and through it go2rtc's consumer), time
//! stamped, counted and offered to the sampler; forwarded frames go into the camera's
//! latest-frame mailbox.

use std::io::{self, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

use crate::clock::{FrameClock, now_ms};
use crate::frame::{Frame, Mailbox, OutputSpec};
use crate::sampler::{Sampler, SamplerConfig, SamplerControl};

/// Counters of one camera output, shared by its reader, its supervisor and the daemon's health
/// report.
#[derive(Debug)]
pub struct IngestStats {
    /// Frames read from ffmpeg (the decode rate while the stream is up).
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
    output: OutputSpec,
    clock: FrameClock,
    sampler: Sampler,
    control: Arc<SamplerControl>,
    mailbox: Arc<Mailbox>,
    stats: Arc<IngestStats>,
    now: fn() -> i64,
}

impl FrameReader {
    /// A reader of `output` frames (the geometry and rate the command was built for).
    pub fn new(
        run: u64,
        output: OutputSpec,
        sampler: SamplerConfig,
        control: Arc<SamplerControl>,
        mailbox: Arc<Mailbox>,
        stats: Arc<IngestStats>,
    ) -> Self {
        Self {
            run,
            output,
            clock: FrameClock::new(output.decode_fps),
            sampler: Sampler::new(sampler, output.decode_fps),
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

    /// Reads rgb24 frames of the output size until EOF (ffmpeg exited or was killed). Returns
    /// the number of frames read; a partial last frame is discarded.
    pub fn run<R: Read>(&mut self, mut src: R) -> io::Result<u64> {
        let frame_bytes = self.output.frame_bytes();
        let mut frame_num: u64 = 0;
        // One read buffer, reused while the sampler drops frames and handed off (replaced by a
        // fresh one) only when it forwards: no allocation per dropped frame (2.76 MB each on
        // the main canvas).
        let mut data = vec![0u8; frame_bytes];
        loop {
            match src.read_exact(&mut data) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(frame_num),
                Err(e) => return Err(e),
            }
            self.stats.frames_decoded.fetch_add(1, Ordering::Relaxed);
            let Some(ts_ms) = self.clock.timestamp(frame_num, (self.now)()) else {
                // Decoder burst (a duplicate flood after a source timestamp jump): counted as
                // decoded, never timestamped or sampled.
                frame_num += 1;
                continue;
            };
            self.stats.last_frame_ms.store(ts_ms, Ordering::Relaxed);
            if self.sampler.forward(self.control.is_active(ts_ms)) {
                self.stats.frames_forwarded.fetch_add(1, Ordering::Relaxed);
                self.mailbox.put(Frame {
                    run: self.run,
                    frame_num,
                    ts_ms,
                    width: self.output.width,
                    height: self.output.height,
                    data: std::mem::replace(&mut data, vec![0u8; frame_bytes]),
                });
            }
            frame_num += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{MAIN_CANVAS, SUB_OUTPUT};
    use std::io::Cursor;

    const FRAME_BYTES: usize = SUB_OUTPUT.frame_bytes();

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
            SUB_OUTPUT,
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
    fn a_decoder_flood_is_counted_but_not_stamped_ahead() {
        // 50 frames in the same millisecond: the 2 s burst allowance (20 frames at 10 fps)
        // passes, the rest are dropped instead of being stamped into the future.
        let mailbox = Arc::new(Mailbox::new());
        let stats = Arc::new(IngestStats::default());
        let control = Arc::new(SamplerControl::default());
        control.set_dog_active(true, 0);
        let bytes = vec![0u8; FRAME_BYTES * 50];
        let mut r = FrameReader::new(
            1,
            SUB_OUTPUT,
            SamplerConfig::default(),
            control,
            Arc::clone(&mailbox),
            Arc::clone(&stats),
        )
        .with_now(fixed_now);
        assert_eq!(r.run(Cursor::new(bytes)).unwrap(), 50);
        let s = stats.snapshot(&mailbox);
        assert_eq!((s.frames_decoded, s.frames_forwarded), (50, 20));
        assert_eq!(s.last_frame_ms, Some(1_000_019));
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
            SUB_OUTPUT,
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
    fn main_canvas_frames_have_the_canvas_size_and_tile_rate() {
        let mut bytes = Vec::new();
        for n in 0..6u8 {
            bytes.extend(std::iter::repeat_n(n, MAIN_CANVAS.frame_bytes()));
        }
        let mailbox = Arc::new(Mailbox::new());
        let stats = Arc::new(IngestStats::default());
        let tiles = SamplerConfig {
            idle_fps: 1.0,
            active_fps: 5.0,
        };
        let mut r = FrameReader::new(
            1,
            MAIN_CANVAS,
            tiles,
            Arc::new(SamplerControl::default()),
            Arc::clone(&mailbox),
            Arc::clone(&stats),
        )
        .with_now(fixed_now);
        assert_eq!(r.run(Cursor::new(bytes)).unwrap(), 6);
        let s = stats.snapshot(&mailbox);
        // 1 fps of 5: frames 0 and 5.
        assert_eq!((s.frames_decoded, s.frames_forwarded), (6, 2));
        let f = mailbox.take().unwrap();
        assert_eq!((f.frame_num, f.width, f.height), (5, 1280, 720));
        assert_eq!(f.data.len(), 2_764_800);
        assert!(f.data.iter().all(|b| *b == 5));
    }

    /// A main stream source that records, for each frame, the address and first byte of the
    /// buffer it is read into, and takes frame 5 out of the mailbox while frame 6 is read.
    struct Probe {
        src: Cursor<Vec<u8>>,
        frame_bytes: usize,
        /// (address, first byte before the read) per frame.
        starts: Vec<(usize, u8)>,
        mailbox: Arc<Mailbox>,
        taken: Option<Frame>,
    }

    impl Read for Probe {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let pos = usize::try_from(self.src.position()).unwrap();
            if pos % self.frame_bytes == 0 && pos < self.src.get_ref().len() {
                self.starts.push((buf.as_ptr() as usize, buf[0]));
                if pos / self.frame_bytes == 6 {
                    self.taken = self.mailbox.take();
                }
            }
            self.src.read(buf)
        }
    }

    #[test]
    fn dropped_frames_reuse_one_buffer_and_forwarded_ones_keep_theirs() {
        let frame_bytes = MAIN_CANVAS.frame_bytes();
        // Frame n is all n + 1, so a fresh (zeroed) buffer is told apart from a reused one.
        let mut bytes = Vec::with_capacity(frame_bytes * 10);
        for n in 1..=10u8 {
            bytes.extend(std::iter::repeat_n(n, frame_bytes));
        }
        let mailbox = Arc::new(Mailbox::new());
        let stats = Arc::new(IngestStats::default());
        let tiles = SamplerConfig {
            idle_fps: 1.0,
            active_fps: 5.0,
        };
        let mut probe = Probe {
            src: Cursor::new(bytes),
            frame_bytes,
            starts: Vec::new(),
            mailbox: Arc::clone(&mailbox),
            taken: None,
        };
        let mut r = FrameReader::new(
            1,
            MAIN_CANVAS,
            tiles,
            Arc::new(SamplerControl::default()),
            Arc::clone(&mailbox),
            Arc::clone(&stats),
        )
        .with_now(fixed_now);
        assert_eq!(r.run(&mut probe).unwrap(), 10);
        // 1 fps of 5: frames 0 and 5 forwarded (10 frames at once stay within the burst
        // allowance).
        assert_eq!(stats.snapshot(&mailbox).frames_forwarded, 2);
        let s = &probe.starts;
        assert_eq!(s.len(), 10);
        // A fresh buffer only after a hand-off (frames 0, 1 and 6); every other frame is read
        // over the dropped one before it.
        let before: Vec<u8> = s.iter().map(|&(_, b)| b).collect();
        assert_eq!(before, [0, 0, 2, 3, 4, 5, 0, 7, 8, 9]);
        assert!(s[1..=5].iter().all(|&(p, _)| p == s[1].0), "{s:x?}");
        assert!(s[6..].iter().all(|&(p, _)| p == s[6].0), "{s:x?}");
        // Forwarded without a copy, and never written to after the hand-off.
        let five = probe.taken.expect("frame 5 forwarded");
        assert_eq!(five.frame_num, 5);
        assert_eq!(five.data.as_ptr() as usize, s[5].0);
        assert!(five.data.iter().all(|b| *b == 6));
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
