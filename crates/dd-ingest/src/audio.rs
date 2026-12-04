//! Camera audio: one ffmpeg child per camera decodes the go2rtc loopback audio (the recorder's
//! producer, `<rtsp url>?audio`) to 16 kHz mono s16le and the reader cuts it into 100 ms
//! [`PcmChunk`]s with wall-clock timestamps.
//!
//! Supervision reuses the video path: serialised spawns, the stderr classifier, the restart
//! backoff and the bounded join after exit. A run that delivers no bytes for [`AUDIO_STALL`]
//! is restarted. The first chunk of every run, and the first after a dropped one, carry
//! `discontinuity = true` so the analyser resets its DSP state.

use std::fmt;
use std::io::{self, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ffmpeg_sidecar::command::FfmpegCommand;

use crate::args::{CommandSpec, Input, RTSP_IO_TIMEOUT_US};
use crate::clock::now_ms;
use crate::frame::OutputSpec;
use crate::supervise::{
    EventSink, Helper, IngestEvent, IngestState, JOIN_AFTER_EXIT, RunEnd, StopSignal,
    SupervisorTiming, child_env, drain_stderr, spawn_serialised,
};

/// Sample rate of the decoded audio.
pub const AUDIO_RATE: u32 = 16_000;
/// Samples per chunk: 100 ms.
pub const CHUNK_SAMPLES: usize = 1_600;
const CHUNK_BYTES: usize = CHUNK_SAMPLES * 2;
/// No bytes for this long ends a run (capped by `SupervisorTiming::stall`).
pub const AUDIO_STALL: Duration = Duration::from_secs(5);
/// Seconds of chunks the clock anchor minimum is taken over.
pub const ANCHOR_WINDOW_SECS: usize = 5;
/// Seconds of audio a burst may deliver at once before the rate cap drops chunks.
pub const BURST_SECS: i64 = 2;
/// Sustained input rate allowed, as a multiple of real time.
pub const MAX_RATE_FACTOR: i64 = 2;

const CHUNK_MS: i64 = 100;
const _: () = assert!(CHUNK_SAMPLES == 1_600 && AUDIO_RATE == 16_000);

/// The audio command of one camera. An RTSP input is the go2rtc loopback audio; a lavfi input
/// (read in real time) is for tests.
pub fn audio_command(ffmpeg: &Path, input: &Input) -> CommandSpec {
    let mut args: Vec<String> = ["-hide_banner", "-nostdin", "-loglevel", "warning"]
        .map(String::from)
        .to_vec();
    match input {
        Input::Rtsp(url) => {
            args.extend(["-rtsp_transport".into(), "tcp".into()]);
            args.extend(["-timeout".into(), RTSP_IO_TIMEOUT_US.to_string()]);
            args.extend(["-use_wallclock_as_timestamps".into(), "1".into()]);
            args.extend(["-i".into(), url.clone()]);
        }
        Input::Lavfi(graph) => {
            args.extend(["-re", "-f", "lavfi", "-i"].map(String::from));
            args.push(graph.clone());
        }
    }
    args.extend(
        [
            "-map",
            "0:a:0",
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            "-f",
            "s16le",
            "pipe:1",
        ]
        .map(String::from),
    );
    CommandSpec {
        program: ffmpeg.to_path_buf(),
        args,
        // Not video: the supervisor-facing geometry is unused for audio.
        output: OutputSpec {
            width: 0,
            height: 0,
            decode_fps: 0,
        },
        fallback_args: None,
    }
}

/// 100 ms of audio.
#[derive(Debug, Clone)]
pub struct PcmChunk {
    pub camera_id: Arc<str>,
    /// ffmpeg run of this camera, from 1.
    pub run: u64,
    /// Wall clock (UTC ms) of the first sample.
    pub start_ms: i64,
    pub samples: Vec<i16>,
    /// True on the first chunk of a run and after any dropped chunk.
    pub discontinuity: bool,
}

#[derive(Debug, Clone)]
pub struct AudioIngestConfig {
    pub camera_id: String,
    pub command: CommandSpec,
    pub timing: SupervisorTiming,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct AudioStats {
    /// Chunks handed to the consumer.
    pub chunks: u64,
    /// Chunks dropped (full queue or input outrunning real time).
    pub dropped_chunks: u64,
    /// Unplanned ffmpeg restarts.
    pub restarts: u64,
    pub last_chunk_ms: Option<i64>,
}

/// Wall-clock chunk timestamps: anchor + `samples / 16000`, where the anchor is the minimum of
/// `arrival - nominal end of chunk` over the last [`ANCHOR_WINDOW_SECS`]. Stamps are strictly
/// increasing within a run, and a chunk is not stamped ahead of its arrival (except by 1 ms per
/// chunk of a burst, to keep the order); input that outruns real time beyond a [`BURST_SECS`]
/// burst (go2rtc filling a timestamp jump) is dropped.
#[derive(Debug, Clone)]
pub struct AudioClock {
    window: usize,
    offsets: std::collections::VecDeque<i64>,
    samples: u64,
    last_ts: Option<i64>,
    /// Token bucket in milli-samples-equivalent: ms of audio * 1000.
    credit: i64,
    last_arrival: Option<i64>,
}

impl Default for AudioClock {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioClock {
    pub fn new() -> Self {
        Self {
            window: ANCHOR_WINDOW_SECS * 10,
            offsets: std::collections::VecDeque::new(),
            samples: 0,
            last_ts: None,
            credit: Self::burst_credit(),
            last_arrival: None,
        }
    }

    fn burst_credit() -> i64 {
        BURST_SECS * 1000 * 1000
    }

    /// Forget the anchor (a new ffmpeg run).
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Timestamp (UTC ms) of the first sample of the next `n` samples that arrived at
    /// `arrival_ms`; `None` drops them (input outran real time). Every chunk of a run must be
    /// passed, dropped or not: the sample count is the clock.
    pub fn stamp(&mut self, n: usize, arrival_ms: i64) -> Option<i64> {
        let start_nominal = ms_of(self.samples);
        self.samples += n as u64;
        let end_nominal = ms_of(self.samples);
        if self.offsets.len() >= self.window {
            self.offsets.pop_front();
        }
        self.offsets
            .push_back(arrival_ms.saturating_sub(end_nominal));
        let elapsed = self
            .last_arrival
            .map_or(0, |last| arrival_ms.saturating_sub(last).max(0));
        self.last_arrival = Some(arrival_ms.max(self.last_arrival.unwrap_or(i64::MIN)));
        self.credit = self
            .credit
            .saturating_add(elapsed.saturating_mul(MAX_RATE_FACTOR * 1000))
            .min(Self::burst_credit());
        let cost = i64::try_from(n).unwrap_or(i64::MAX) * 1000 * 1000 / i64::from(AUDIO_RATE);
        if self.credit < cost {
            return None;
        }
        let anchor = self.offsets.iter().copied().min().unwrap_or(arrival_ms);
        let mut ts = anchor.saturating_add(start_nominal);
        // The chunk ends at `ts + duration`; never later than its arrival.
        let duration = i64::try_from(n).unwrap_or(0) * 1000 / i64::from(AUDIO_RATE);
        if ts + duration > arrival_ms.saturating_add(1) {
            ts = arrival_ms - duration;
        }
        // Strictly increasing wins over the arrival bound: in a burst (chunks arriving in the
        // same ms) each chunk is 1 ms after the previous one, so it ends at most that far ahead.
        if let Some(last) = self.last_ts
            && ts <= last
        {
            ts = last + 1;
        }
        self.credit -= cost;
        self.last_ts = Some(ts);
        Some(ts)
    }
}

fn ms_of(samples: u64) -> i64 {
    i64::try_from(samples.saturating_mul(1000) / u64::from(AUDIO_RATE)).unwrap_or(i64::MAX)
}

#[derive(Debug)]
struct Counters {
    /// Chunks read from ffmpeg (stall progress).
    reads: AtomicU64,
    chunks: AtomicU64,
    dropped: AtomicU64,
    restarts: AtomicU64,
    last_chunk_ms: AtomicI64,
    receiver_gone: AtomicBool,
}

impl Counters {
    fn new() -> Self {
        Self {
            reads: AtomicU64::new(0),
            chunks: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            restarts: AtomicU64::new(0),
            last_chunk_ms: AtomicI64::new(i64::MIN),
            receiver_gone: AtomicBool::new(false),
        }
    }
}

/// Cuts a byte stream into chunks and sends them.
struct ChunkReader {
    camera_id: Arc<str>,
    run: u64,
    clock: AudioClock,
    pending_discontinuity: bool,
    tx: SyncSender<PcmChunk>,
    counters: Arc<Counters>,
}

impl ChunkReader {
    fn run<R: Read>(&mut self, mut src: R) -> io::Result<()> {
        let mut buf = [0u8; CHUNK_BYTES];
        loop {
            src.read_exact(&mut buf)?;
            self.counters.reads.fetch_add(1, Ordering::Relaxed);
            self.handle(&buf, now_ms())?;
        }
    }

    fn handle(&mut self, bytes: &[u8], arrival_ms: i64) -> io::Result<()> {
        let Some(start_ms) = self.clock.stamp(bytes.len() / 2, arrival_ms) else {
            self.counters.dropped.fetch_add(1, Ordering::Relaxed);
            self.pending_discontinuity = true;
            return Ok(());
        };
        let samples = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes(*b))
            .collect();
        let chunk = PcmChunk {
            camera_id: Arc::clone(&self.camera_id),
            run: self.run,
            start_ms,
            samples,
            discontinuity: self.pending_discontinuity,
        };
        match self.tx.try_send(chunk) {
            Ok(()) => {
                self.pending_discontinuity = false;
                self.counters.chunks.fetch_add(1, Ordering::Relaxed);
                self.counters
                    .last_chunk_ms
                    .store(start_ms + CHUNK_MS, Ordering::Relaxed);
            }
            Err(TrySendError::Full(_)) => {
                self.counters.dropped.fetch_add(1, Ordering::Relaxed);
                self.pending_discontinuity = true;
            }
            Err(TrySendError::Disconnected(_)) => {
                self.counters.receiver_gone.store(true, Ordering::Relaxed);
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "receiver gone"));
            }
        }
        Ok(())
    }
}

/// A running audio ingest. Dropping it stops it too.
pub struct AudioIngest {
    camera_id: String,
    stop: Arc<StopSignal>,
    thread: Option<JoinHandle<()>>,
    counters: Arc<Counters>,
}

impl fmt::Debug for AudioIngest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AudioIngest")
            .field("camera_id", &self.camera_id)
            .field("running", &self.thread.is_some())
            .finish_non_exhaustive()
    }
}

struct Ctx {
    config: AudioIngestConfig,
    camera: Arc<str>,
    stop: Arc<StopSignal>,
    counters: Arc<Counters>,
    tx: SyncSender<PcmChunk>,
    sink: EventSink,
}

impl Ctx {
    fn emit(&self, state: IngestState, reason: Option<String>, run: u64) {
        (self.sink)(IngestEvent {
            camera_id: self.config.camera_id.clone(),
            state,
            reason,
            run,
            at_ms: now_ms(),
        });
    }
}

impl AudioIngest {
    /// Starts supervising ffmpeg for one camera's audio. Chunks go to `tx` (`try_send`: a full
    /// queue drops the chunk and marks the next one as a discontinuity); `sink` gets every
    /// state change.
    pub fn start(
        cfg: AudioIngestConfig,
        tx: SyncSender<PcmChunk>,
        sink: EventSink,
    ) -> io::Result<Self> {
        let stop = Arc::new(StopSignal::default());
        let counters = Arc::new(Counters::new());
        let camera_id = cfg.camera_id.clone();
        let ctx = Ctx {
            camera: Arc::from(cfg.camera_id.as_str()),
            config: cfg,
            stop: Arc::clone(&stop),
            counters: Arc::clone(&counters),
            tx,
            sink,
        };
        let thread = thread::Builder::new()
            .name(format!("audio-{camera_id}"))
            .spawn(move || supervise(&ctx))?;
        Ok(Self {
            camera_id,
            stop,
            thread: Some(thread),
            counters,
        })
    }

    pub fn camera_id(&self) -> &str {
        &self.camera_id
    }

    pub fn stats(&self) -> AudioStats {
        let c = &self.counters;
        let last = c.last_chunk_ms.load(Ordering::Relaxed);
        AudioStats {
            chunks: c.chunks.load(Ordering::Relaxed),
            dropped_chunks: c.dropped.load(Ordering::Relaxed),
            restarts: c.restarts.load(Ordering::Relaxed),
            last_chunk_ms: (last != i64::MIN).then_some(last),
        }
    }

    /// Kills ffmpeg and returns once it has exited and the ingest threads have ended.
    /// Blocking (well under a second).
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.stop.stop();
        if let Some(t) = self.thread.take()
            && t.join().is_err()
        {
            tracing::error!(camera = %self.camera_id, "audio supervisor thread panicked");
        }
    }
}

impl Drop for AudioIngest {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn supervise(ctx: &Ctx) {
    let timing = ctx.config.timing;
    let mut backoff = timing.backoff_initial;
    let mut run: u64 = 0;
    loop {
        run += 1;
        ctx.emit(IngestState::Starting, None, run);
        let (end, healthy_for) = run_once(ctx, run);
        if end == RunEnd::Stopped || ctx.counters.receiver_gone.load(Ordering::Relaxed) {
            break;
        }
        ctx.counters.restarts.fetch_add(1, Ordering::Relaxed);
        let reason = end.to_string();
        tracing::warn!(camera = %ctx.config.camera_id, run, %reason, "audio ingest restarting");
        ctx.emit(IngestState::StreamError, Some(reason), run);
        let (delay, next) = timing.backoff_step(backoff, healthy_for);
        if ctx.stop.wait(delay) {
            break;
        }
        backoff = next;
    }
    ctx.emit(IngestState::Stopped, None, run);
}

fn run_once(ctx: &Ctx, run: u64) -> (RunEnd, Duration) {
    let spec = &ctx.config.command;
    let camera = ctx.config.camera_id.as_str();
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .env_clear()
        .envs(child_env())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match spawn_serialised(|| FfmpegCommand::from(cmd).spawn()) {
        Ok(c) => c,
        Err(e) => return (RunEnd::SpawnFailed(e.to_string()), Duration::ZERO),
    };
    drop(child.take_stdin());
    let (Some(stdout), Some(stderr)) = (child.take_stdout(), child.take_stderr()) else {
        let _ = child.kill();
        let _ = child.wait();
        return (
            RunEnd::SpawnFailed("stdio not piped".into()),
            Duration::ZERO,
        );
    };

    let started = Instant::now();
    let (verdict_tx, verdicts) = mpsc::channel::<RunEnd>();
    let last_line = Arc::new(Mutex::new(None::<String>));
    let hw_chain = Arc::new(AtomicBool::new(false));

    let mut reader = ChunkReader {
        camera_id: Arc::clone(&ctx.camera),
        run,
        clock: AudioClock::new(),
        pending_discontinuity: true,
        tx: ctx.tx.clone(),
        counters: Arc::clone(&ctx.counters),
    };
    let reader_thread = Helper::spawn(format!("audio-{camera}-read"), move || {
        if let Err(e) = reader.run(stdout) {
            tracing::debug!(error = %e, "ffmpeg audio read ended");
        }
    });
    let stderr_thread = {
        let camera = camera.to_owned();
        let last_line = Arc::clone(&last_line);
        let timing = ctx.config.timing;
        Helper::spawn(format!("audio-{camera}-log"), move || {
            drain_stderr(&camera, stderr, &timing, &last_line, &hw_chain, &verdict_tx);
        })
    };

    let mut end = match (&reader_thread, &stderr_thread) {
        (Ok(_), Ok(_)) => watch(ctx, run, &mut child, &verdicts, started),
        (Err(e), _) | (_, Err(e)) => (RunEnd::SpawnFailed(format!("thread: {e}")), None),
    };
    let _ = child.kill();
    let _ = child.wait();
    let deadline = Instant::now() + JOIN_AFTER_EXIT;
    for t in [reader_thread, stderr_thread].into_iter().flatten() {
        t.join_within(deadline.saturating_duration_since(Instant::now()), camera);
    }
    if let RunEnd::Exited { last_line: l, .. } = &mut end.0 {
        l.clone_from(&last_line.lock().unwrap_or_else(PoisonError::into_inner));
    }
    let healthy_for = end.1.map_or(Duration::ZERO, |t| t.elapsed());
    (end.0, healthy_for)
}

fn watch(
    ctx: &Ctx,
    run: u64,
    child: &mut ffmpeg_sidecar::child::FfmpegChild,
    verdicts: &mpsc::Receiver<RunEnd>,
    started: Instant,
) -> (RunEnd, Option<Instant>) {
    let timing = &ctx.config.timing;
    let stall = timing.stall.min(AUDIO_STALL);
    let mut last_count = ctx.counters.reads.load(Ordering::Relaxed);
    let mut last_progress = started;
    let mut first: Option<Instant> = None;
    loop {
        if ctx.stop.wait(timing.poll) || ctx.counters.receiver_gone.load(Ordering::Relaxed) {
            return (RunEnd::Stopped, first);
        }
        if let Ok(v) = verdicts.try_recv() {
            return (v, first);
        }
        match child.as_inner_mut().try_wait() {
            Ok(Some(status)) => {
                return (
                    RunEnd::Exited {
                        status: status.to_string(),
                        last_line: None,
                    },
                    first,
                );
            }
            Ok(None) => {}
            Err(e) => {
                return (
                    RunEnd::Exited {
                        status: e.to_string(),
                        last_line: None,
                    },
                    first,
                );
            }
        }
        let count = ctx.counters.reads.load(Ordering::Relaxed);
        if count == last_count {
            if last_progress.elapsed() >= stall {
                return (RunEnd::Stalled(stall), first);
            }
        } else {
            last_count = count;
            last_progress = Instant::now();
            if first.is_none() {
                first = Some(last_progress);
                ctx.emit(IngestState::Analysing, None, run);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHUNK_I16: i16 = 1_600;

    #[test]
    fn rtsp_args_match_the_design() {
        let input = Input::rtsp("rtsp://127.0.0.1:8554/garden_main?audio").unwrap();
        let cmd = audio_command(Path::new("/usr/bin/ffmpeg"), &input);
        let line = cmd.args.join(" ");
        assert_eq!(
            line,
            "-hide_banner -nostdin -loglevel warning -rtsp_transport tcp -timeout 5000000 \
             -use_wallclock_as_timestamps 1 -i rtsp://127.0.0.1:8554/garden_main?audio \
             -map 0:a:0 -vn -sn -dn -ac 1 -ar 16000 -c:a pcm_s16le -f s16le pipe:1"
        );
    }

    #[test]
    fn clock_steady_input_is_stamped_at_arrival() {
        let mut c = AudioClock::new();
        let t0 = 1_000_000;
        let mut prev = i64::MIN;
        for i in 0..100 {
            let arrival = t0 + (i + 1) * CHUNK_MS;
            let ts = c.stamp(CHUNK_SAMPLES, arrival).unwrap();
            assert_eq!(ts, arrival - CHUNK_MS, "chunk {i}");
            assert!(ts > prev);
            prev = ts;
        }
    }

    #[test]
    fn clock_start_burst_is_absorbed_then_anchored_low() {
        let mut c = AudioClock::new();
        let t0 = 5_000_000;
        let mut prev = i64::MIN;
        // 1 s of audio arrives at once (ffmpeg start-up), then real time.
        for i in 0..10 {
            let ts = c.stamp(CHUNK_SAMPLES, t0).unwrap();
            // Strictly increasing wins over the arrival bound: 1 ms ahead per burst chunk.
            assert!(ts > prev, "chunk {i}: {ts} after {prev}");
            assert!(ts + CHUNK_MS <= t0 + i, "chunk {i}: {ts}");
            assert!(i == 0 || ts > t0 - 1100);
            prev = ts;
        }
        for i in 1..=20 {
            let arrival = t0 + 1000 + i * CHUNK_MS;
            let ts = c.stamp(CHUNK_SAMPLES, arrival).unwrap();
            assert!(ts > prev, "chunk {i}: {ts} after {prev}");
            assert!(ts + CHUNK_MS <= arrival + 1);
            prev = ts;
        }
    }

    #[test]
    fn clock_drops_input_outrunning_real_time() {
        let mut c = AudioClock::new();
        let mut kept = 0;
        let mut dropped = 0;
        for _ in 0..200 {
            // 20 s of audio at one instant.
            if c.stamp(CHUNK_SAMPLES, 9_000_000).is_some() {
                kept += 1;
            } else {
                dropped += 1;
            }
        }
        assert!((20..=21).contains(&kept), "kept {kept}");
        assert_eq!(kept + dropped, 200);
    }

    fn reader(cap: usize) -> (ChunkReader, mpsc::Receiver<PcmChunk>) {
        let (tx, rx) = mpsc::sync_channel(cap);
        (
            ChunkReader {
                camera_id: Arc::from("fake-1"),
                run: 3,
                clock: AudioClock::new(),
                pending_discontinuity: true,
                tx,
                counters: Arc::new(Counters::new()),
            },
            rx,
        )
    }

    #[test]
    fn reader_cuts_100ms_chunks_and_marks_the_first() {
        let (mut r, rx) = reader(10);
        let mut bytes = Vec::new();
        for i in 0..CHUNK_I16 * 3 {
            bytes.extend_from_slice(&i.to_le_bytes());
        }
        let n = bytes.len();
        assert_eq!(n, CHUNK_BYTES * 3);
        r.run(&bytes[..]).unwrap_err(); // EOF after three chunks
        let chunks: Vec<_> = rx.try_iter().collect();
        assert_eq!(chunks.len(), 3);
        assert!(chunks[0].discontinuity);
        assert!(!chunks[1].discontinuity && !chunks[2].discontinuity);
        assert!(
            chunks
                .iter()
                .all(|c| c.samples.len() == CHUNK_SAMPLES && c.run == 3)
        );
        assert_eq!(chunks[1].samples[0], CHUNK_I16);
        assert_eq!(&*chunks[0].camera_id, "fake-1");
    }

    #[test]
    fn full_queue_drops_and_marks_the_next_chunk() {
        let (mut r, rx) = reader(1);
        let bytes = [0u8; CHUNK_BYTES];
        r.handle(&bytes, 10_000).unwrap(); // sent
        r.handle(&bytes, 10_100).unwrap(); // full: dropped
        assert_eq!(r.counters.dropped.load(Ordering::Relaxed), 1);
        assert!(rx.recv().unwrap().discontinuity); // first of the run
        r.handle(&bytes, 10_200).unwrap();
        let c = rx.recv().unwrap();
        assert!(c.discontinuity);
        r.handle(&bytes, 10_300).unwrap();
        assert!(!rx.recv().unwrap().discontinuity);
    }

    #[test]
    fn disconnected_receiver_ends_the_reader() {
        let (mut r, rx) = reader(1);
        drop(rx);
        let e = r.handle(&[0u8; CHUNK_BYTES], 1).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::BrokenPipe);
        assert!(r.counters.receiver_gone.load(Ordering::Relaxed));
    }
}
