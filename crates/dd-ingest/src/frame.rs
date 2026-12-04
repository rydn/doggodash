//! Decoded rgb24 frame, the output geometries and the single-slot latest-frame mailbox.
//!
//! The reader thread puts every forwarded frame into its camera's mailbox; a newer frame
//! replaces one the inference thread has not taken yet (counted as dropped), so a slow detector
//! never stalls ffmpeg (and through it go2rtc's consumer). One [`Wakeup`] shared by all
//! mailboxes lets the inference thread sleep until any camera has a frame.

use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

/// What one ffmpeg run emits: `width x height` packed rgb24 frames at a constant `decode_fps`
/// (the sampler forwards a subset).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputSpec {
    pub width: u32,
    pub height: u32,
    pub decode_fps: u32,
}

impl OutputSpec {
    /// Bytes of one packed rgb24 frame.
    pub const fn frame_bytes(&self) -> usize {
        self.width as usize * self.height as usize * 3
    }
}

/// The sub stream, stretched (bilinear, no letterbox) to the 384x384 detector input at 10 fps,
/// so normalised boxes map 1:1 back onto the 16:9 frame.
pub const SUB_OUTPUT: OutputSpec = OutputSpec {
    width: 384,
    height: 384,
    decode_fps: 10,
};

/// The main stream canvas (2.76 MB per frame) at 5 fps: dd-vision cuts the 2x2 tiles and the
/// crops that follow small tracks from it.
pub const MAIN_CANVAS: OutputSpec = OutputSpec {
    width: 1280,
    height: 720,
    decode_fps: 5,
};

/// One decoded frame, packed rgb24, row-major, `width * height * 3` bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct Frame {
    /// ffmpeg run of this camera that produced the frame (1 for the first, +1 per restart).
    pub run: u64,
    /// Frame number within the run, from 0, at the decode rate.
    pub frame_num: u64,
    /// Estimated wall-clock capture time, UTC ms.
    pub ts_ms: i64,
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

impl fmt::Debug for Frame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Frame")
            .field("run", &self.run)
            .field("frame_num", &self.frame_num)
            .field("ts_ms", &self.ts_ms)
            .field("width", &self.width)
            .field("height", &self.height)
            .field("bytes", &self.data.len())
            .finish()
    }
}

/// A generation counter with a condition variable: producers bump it, the consumer waits for a
/// change.
#[derive(Debug, Default)]
pub struct Wakeup {
    generation: Mutex<u64>,
    cv: Condvar,
}

impl Wakeup {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn notify(&self) {
        let mut g = self
            .generation
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *g = g.wrapping_add(1);
        self.cv.notify_all();
    }

    pub fn generation(&self) -> u64 {
        *self
            .generation
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits until the generation differs from `seen` or `timeout` passes; returns the current
    /// generation. Read the generation before polling the mailboxes, then wait with it, so a
    /// frame put in between is not slept through.
    pub fn wait(&self, seen: u64, timeout: Duration) -> u64 {
        let g = self
            .generation
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let (g, _) = self
            .cv
            .wait_timeout_while(g, timeout, |g| *g == seen)
            .unwrap_or_else(PoisonError::into_inner);
        *g
    }
}

/// Single-slot latest-frame mailbox of one camera.
#[derive(Debug, Default)]
pub struct Mailbox {
    slot: Mutex<Option<Frame>>,
    dropped: AtomicU64,
    taken: AtomicU64,
    wakeup: Option<Arc<Wakeup>>,
}

impl Mailbox {
    pub fn new() -> Self {
        Self::default()
    }

    /// A mailbox that notifies `wakeup` on every put.
    pub fn with_wakeup(wakeup: Arc<Wakeup>) -> Self {
        Self {
            wakeup: Some(wakeup),
            ..Self::default()
        }
    }

    /// Stores `frame`, replacing (and counting as dropped) an unconsumed one. Returns true when
    /// a frame was replaced.
    pub fn put(&self, frame: Frame) -> bool {
        let replaced = self
            .slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .replace(frame)
            .is_some();
        if replaced {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        if let Some(w) = &self.wakeup {
            w.notify();
        }
        replaced
    }

    /// Takes the latest frame, if any.
    pub fn take(&self) -> Option<Frame> {
        let frame = self
            .slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if frame.is_some() {
            self.taken.fetch_add(1, Ordering::Relaxed);
        }
        frame
    }

    /// Discards a waiting frame without counting it (pause, PTZ move). Returns true when one
    /// was waiting.
    pub fn clear(&self) -> bool {
        self.slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
            .is_some()
    }

    /// Frames replaced before the consumer took them.
    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// Frames the consumer took.
    pub fn taken(&self) -> u64 {
        self.taken.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Instant;

    fn frame(n: u64) -> Frame {
        Frame {
            run: 1,
            frame_num: n,
            ts_ms: i64::try_from(n).unwrap() * 100,
            width: 2,
            height: 1,
            data: vec![0; 6],
        }
    }

    #[test]
    fn newer_frame_replaces_and_counts_a_drop() {
        let mb = Mailbox::new();
        assert!(!mb.put(frame(0)));
        assert!(mb.put(frame(1)));
        assert!(mb.put(frame(2)));
        assert_eq!(mb.dropped(), 2);
        assert_eq!(mb.take().unwrap().frame_num, 2);
        assert!(mb.take().is_none());
        assert_eq!(mb.taken(), 1);
        assert!(!mb.put(frame(3)));
        assert!(mb.clear());
        assert!(mb.take().is_none());
        assert_eq!(mb.dropped(), 2);
    }

    #[test]
    fn wakeup_returns_on_put_from_another_thread() {
        let w = Wakeup::new();
        let mb = Arc::new(Mailbox::with_wakeup(Arc::clone(&w)));
        let seen = w.generation();
        let producer = {
            let mb = Arc::clone(&mb);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(20));
                mb.put(frame(7));
            })
        };
        let start = Instant::now();
        let g = w.wait(seen, Duration::from_secs(5));
        assert_ne!(g, seen);
        assert!(start.elapsed() < Duration::from_secs(4));
        assert_eq!(mb.take().unwrap().frame_num, 7);
        producer.join().unwrap();
    }

    #[test]
    fn wakeup_times_out_without_a_put() {
        let w = Wakeup::new();
        let seen = w.generation();
        assert_eq!(w.wait(seen, Duration::from_millis(10)), seen);
    }

    #[test]
    fn output_frame_sizes() {
        assert_eq!(SUB_OUTPUT.frame_bytes(), 442_368);
        assert_eq!(MAIN_CANVAS.frame_bytes(), 2_764_800);
    }

    #[test]
    fn debug_does_not_dump_pixels() {
        let s = format!("{:?}", frame(1));
        assert!(s.contains("bytes: 6"));
    }
}
