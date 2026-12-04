//! ffmpeg stderr classifier (stall and RTSP read failures) with rate-limited logging.
//!
//! Lessons from the Node recorder (`apps/server/src/recorder/stderr.ts`): ffmpeg does not exit
//! when go2rtc's upstream drops. It logs "Failed reading RTSP data: Operation timed out" and
//! continues on go2rtc's resumed session, so the supervisor restarts it on that line (the outage
//! becomes a `stream_error` gap). A burst of timestamp warnings means a session resumed after a
//! shorter outage. A warning repeated 70 times a second must not flood the daemon log.

use std::collections::HashMap;
use std::collections::VecDeque;

/// What a stderr line means for the supervisor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    /// The RTSP input stopped delivering data; restart ffmpeg.
    InputLost,
    /// Timestamp warning of a resumed session; restart when they flood.
    TimestampJump,
    /// The filter graph or hwaccel could not be set up: no `scale_vt` in this ffmpeg, or frames
    /// `VideoToolbox` did not decode onto the GPU. A run that ends with no frame after such a
    /// line switches to the command's software fallback.
    HwChain,
    Other,
}

pub fn classify(line: &str) -> LineKind {
    let l = line.to_ascii_lowercase();
    if l.contains("failed reading rtsp data") || l.contains("rtsp data: operation timed out") {
        LineKind::InputLost
    } else if l.contains("invalid dropping")
        || l.contains("non-monotonic dts")
        || l.contains("dts discontinuity")
    {
        LineKind::TimestampJump
    } else if l.contains("no such filter")
        || l.contains("filter not found")
        || l.contains("scale_vt")
        || l.contains("hwdownload")
        || l.contains("videotoolbox")
        || l.contains("impossible to convert between the formats")
        || l.contains("error reinitializing filters")
    {
        LineKind::HwChain
    } else {
        LineKind::Other
    }
}

/// The same line apart from addresses and numbers: `[rtsp @ 0x1] DTS 5` ~ `[rtsp @ 0x2] DTS 9`.
pub fn line_key(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '0' && matches!(chars.peek(), Some('x' | 'X')) {
            chars.next();
            while chars.peek().is_some_and(char::is_ascii_hexdigit) {
                chars.next();
            }
            out.push('#');
        } else if c.is_ascii_digit() {
            while chars.peek().is_some_and(char::is_ascii_digit) {
                chars.next();
            }
            out.push('#');
        } else {
            out.push(c);
        }
    }
    out
}

/// What to log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Emit {
    Line(String),
    /// `count` more lines like `sample` were suppressed in the window.
    Repeated {
        sample: String,
        count: u64,
    },
}

#[derive(Debug)]
struct KeyWindow {
    start_ms: u64,
    logged: u32,
    suppressed: u64,
    sample: String,
}

impl KeyWindow {
    fn take_summary(&mut self) -> Option<Emit> {
        if self.suppressed == 0 {
            return None;
        }
        let count = std::mem::take(&mut self.suppressed);
        Some(Emit::Repeated {
            sample: self.sample.clone(),
            count,
        })
    }
}

const MAX_KEYS: usize = 256;

/// Logs the first `max_per_window` lines of each key per window, then one "repeated N times"
/// summary when the window ends (or on [`LineLimiter::flush`]).
#[derive(Debug)]
pub struct LineLimiter {
    max_per_window: u32,
    window_ms: u64,
    windows: HashMap<String, KeyWindow>,
}

impl Default for LineLimiter {
    /// 5 identical lines per minute, like the recorder.
    fn default() -> Self {
        Self::new(5, 60_000)
    }
}

impl LineLimiter {
    pub fn new(max_per_window: u32, window_ms: u64) -> Self {
        Self {
            max_per_window,
            window_ms,
            windows: HashMap::new(),
        }
    }

    /// `now_ms` is any monotonic millisecond clock.
    pub fn push(&mut self, line: &str, now_ms: u64) -> Vec<Emit> {
        let mut out = Vec::new();
        let key = line_key(line);
        if let Some(w) = self.windows.get_mut(&key)
            && now_ms.saturating_sub(w.start_ms) >= self.window_ms
        {
            out.extend(w.take_summary());
            self.windows.remove(&key);
        }
        if !self.windows.contains_key(&key) && self.windows.len() >= MAX_KEYS {
            self.expire(now_ms, &mut out);
        }
        let w = self.windows.entry(key).or_insert_with(|| KeyWindow {
            start_ms: now_ms,
            logged: 0,
            suppressed: 0,
            sample: String::new(),
        });
        if w.logged < self.max_per_window {
            w.logged += 1;
            out.push(Emit::Line(line.to_owned()));
        } else {
            w.suppressed += 1;
            line.clone_into(&mut w.sample);
        }
        out
    }

    /// Report what was suppressed (child exit, shutdown) and forget all windows.
    pub fn flush(&mut self) -> Vec<Emit> {
        let mut out: Vec<Emit> = self
            .windows
            .values_mut()
            .filter_map(KeyWindow::take_summary)
            .collect();
        out.sort_by(|a, b| format!("{a:?}").cmp(&format!("{b:?}")));
        self.windows.clear();
        out
    }

    fn expire(&mut self, now_ms: u64, out: &mut Vec<Emit>) {
        let window_ms = self.window_ms;
        self.windows.retain(|_, w| {
            let keep = now_ms.saturating_sub(w.start_ms) < window_ms;
            if !keep {
                out.extend(w.take_summary());
            }
            keep
        });
        // Still full: many distinct lines inside one window. Drop the oldest.
        while self.windows.len() >= MAX_KEYS {
            let Some(oldest) = self
                .windows
                .iter()
                .min_by_key(|(_, w)| w.start_ms)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(mut w) = self.windows.remove(&oldest) {
                out.extend(w.take_summary());
            }
        }
    }
}

/// Counts timestamp-jump lines in a sliding window.
#[derive(Debug)]
pub struct JumpCounter {
    window_ms: u64,
    times: VecDeque<u64>,
}

impl JumpCounter {
    pub fn new(window_ms: u64) -> Self {
        Self {
            window_ms,
            times: VecDeque::new(),
        }
    }

    /// Records a jump at `now_ms`; returns the count within the window.
    pub fn record(&mut self, now_ms: u64) -> usize {
        self.times.push_back(now_ms);
        while self
            .times
            .front()
            .is_some_and(|t| now_ms.saturating_sub(*t) >= self.window_ms)
        {
            self.times.pop_front();
        }
        self.times.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_ffmpeg_8_lines() {
        assert_eq!(
            classify("[rtsp @ 0x7f8] Failed reading RTSP data: Operation timed out"),
            LineKind::InputLost
        );
        assert_eq!(
            classify("[in#0/rtsp @ 0x1] RTSP data: Operation timed out"),
            LineKind::InputLost
        );
        assert_eq!(
            classify("[vist#0:0/h264 @ 0x1] DTS 123, next:456 st:0 invalid dropping"),
            LineKind::TimestampJump
        );
        assert_eq!(
            classify("Non-monotonic DTS; previous: 1, current: 0"),
            LineKind::TimestampJump
        );
        assert_eq!(
            classify("[h264 @ 0x1] error while decoding MB 3 4"),
            LineKind::Other
        );
        // ffmpeg 8.0.1's lines when the GPU scale chain cannot start.
        for line in [
            "[AVFilterGraph @ 0x1] No such filter: 'scale_vt'",
            "Error opening output files: Filter not found",
            "[hwdownload @ 0x1] Invalid output format nv12 for hwframe download.",
            "[vf#0:0 @ 0x1] Error reinitializing filters!",
            "Impossible to convert between the formats supported by the filter 'Parsed_fps_0' and the filter 'auto_scale_0'",
        ] {
            assert_eq!(classify(line), LineKind::HwChain, "{line}");
        }
    }

    #[test]
    fn keys_ignore_addresses_and_numbers() {
        assert_eq!(
            line_key("[rtsp @ 0x7fA1] DTS 5, next:9"),
            "[rtsp @ #] DTS #, next:#"
        );
        assert_eq!(
            line_key("[rtsp @ 0x2] DTS 77, next:1"),
            line_key("[rtsp @ 0x7fA1] DTS 5, next:9")
        );
        assert_eq!(line_key("x0y"), "x#y");
    }

    #[test]
    fn limiter_logs_first_lines_then_summarises() {
        let mut l = LineLimiter::new(2, 1_000);
        let mut out = Vec::new();
        for i in 0..5 {
            out.extend(l.push(&format!("DTS {i} invalid dropping"), 10));
        }
        assert_eq!(
            out,
            vec![
                Emit::Line("DTS 0 invalid dropping".into()),
                Emit::Line("DTS 1 invalid dropping".into()),
            ]
        );
        // The window ends: the summary comes with the next line of that key.
        let next = l.push("DTS 9 invalid dropping", 1_010);
        assert_eq!(
            next,
            vec![
                Emit::Repeated {
                    sample: "DTS 4 invalid dropping".into(),
                    count: 3
                },
                Emit::Line("DTS 9 invalid dropping".into()),
            ]
        );
        // Other keys are independent.
        assert_eq!(l.push("other", 1_011), vec![Emit::Line("other".into())]);
        assert_eq!(l.flush(), Vec::<Emit>::new());
    }

    #[test]
    fn flush_reports_suppressed_lines() {
        let mut l = LineLimiter::new(1, 60_000);
        l.push("a 1", 0);
        l.push("a 2", 1);
        l.push("a 3", 2);
        assert_eq!(
            l.flush(),
            vec![Emit::Repeated {
                sample: "a 3".into(),
                count: 2
            }]
        );
        assert_eq!(l.push("a 4", 3), vec![Emit::Line("a 4".into())]);
    }

    #[test]
    fn key_table_is_bounded() {
        let mut l = LineLimiter::new(1, 60_000);
        for i in 0..(MAX_KEYS * 2) {
            // Distinct keys: letters, not digits.
            let key: String = format!("{i:b}").replace('0', "a").replace('1', "b");
            l.push(&key, 0);
        }
        assert!(l.windows.len() <= MAX_KEYS);
    }

    #[test]
    fn jump_counter_slides() {
        let mut j = JumpCounter::new(5_000);
        assert_eq!(j.record(0), 1);
        assert_eq!(j.record(4_999), 2);
        assert_eq!(j.record(5_000), 2);
        assert_eq!(j.record(20_000), 1);
    }
}
