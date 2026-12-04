//! Per-camera ffmpeg supervision: restart on exit, stall or read failure, with backoff.
//!
//! One supervisor thread per camera output (the sub stream, and the main canvas where enabled)
//! spawns ffmpeg (through `ffmpeg-sidecar`), a reader thread
//! that drains stdout into the mailbox and a stderr thread that classifies and rate-limits
//! ffmpeg's log. A run ends when ffmpeg exits, when stderr says the RTSP input was lost, when
//! timestamp warnings flood, or when no frame arrives for `stall`; the supervisor then kills
//! ffmpeg, reports `stream_error` and starts the next run after a backoff (1 s doubling to 20 s,
//! back to 1 s after a run that delivered frames for 30 s). [`CameraIngest::stop`] returns only
//! after ffmpeg has exited, so a pause can be confirmed once the go2rtc consumer is gone.
//!
//! Spawns are serialised process-wide ([`spawn_serialised`]): on macOS a child spawned while
//! another thread is spawning can inherit that other child's stdout/stderr pipe ends, which
//! then never reach EOF while it lives. The sub and main supervisors of a camera spawn together
//! (start, resume), and a leaked pipe made a stopped ffmpeg's reader wait for the *other*
//! ffmpeg, so the daemon's shutdown hung until Node's SIGKILL. The reader and stderr threads
//! are also joined with a bound ([`JOIN_AFTER_EXIT`]) once ffmpeg is gone.

use std::fmt;
use std::io::{BufRead, BufReader};
use std::process::{ChildStderr, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ffmpeg_sidecar::command::FfmpegCommand;

use crate::args::{CommandSpec, redact_url};
use crate::clock::now_ms;
use crate::frame::Mailbox;
use crate::reader::{FrameReader, IngestStats, StatsSnapshot};
use crate::sampler::{SamplerConfig, SamplerControl};
use crate::stderr::{Emit, JumpCounter, LineKind, LineLimiter, classify};

/// Restart and backoff timing of one camera.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SupervisorTiming {
    /// Restart when no frame arrived for this long (also from spawn to the first frame).
    pub stall: Duration,
    pub backoff_initial: Duration,
    pub backoff_max: Duration,
    /// A run that delivered frames for this long resets the backoff.
    pub reset_after: Duration,
    /// Supervisor poll interval (exit, stall, stderr verdicts).
    pub poll: Duration,
    /// Restart on this many timestamp-jump lines within `jump_window` ...
    pub jump_limit: usize,
    pub jump_window: Duration,
    /// ... once the run is at least this old (start-up warnings are normal).
    pub jump_min_age: Duration,
}

impl Default for SupervisorTiming {
    fn default() -> Self {
        Self {
            stall: Duration::from_secs(10),
            backoff_initial: Duration::from_secs(1),
            backoff_max: Duration::from_secs(20),
            reset_after: Duration::from_secs(30),
            poll: Duration::from_millis(100),
            jump_limit: 20,
            jump_window: Duration::from_secs(5),
            jump_min_age: Duration::from_secs(15),
        }
    }
}

impl SupervisorTiming {
    /// The delay before the next run and the backoff after it, given the current backoff and
    /// how long the run that just ended delivered frames.
    pub fn backoff_step(&self, current: Duration, healthy_for: Duration) -> (Duration, Duration) {
        let delay = if healthy_for >= self.reset_after {
            self.backoff_initial
        } else {
            current
        };
        (delay, (delay * 2).min(self.backoff_max))
    }
}

/// One camera's ingest settings.
#[derive(Debug, Clone)]
pub struct IngestConfig {
    pub camera_id: String,
    /// Usually [`crate::args::ffmpeg_command`] (sub) or [`crate::args::main_canvas_command`];
    /// its `output` sets the frame size and decode rate the reader expects.
    pub command: CommandSpec,
    pub sampler: SamplerConfig,
    pub timing: SupervisorTiming,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestState {
    /// ffmpeg spawned, no frame yet.
    Starting,
    /// Frames are arriving.
    Analysing,
    /// The run ended unplanned; the next one starts after the backoff.
    StreamError,
    /// [`CameraIngest::stop`] finished: no ffmpeg runs for this camera.
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestEvent {
    pub camera_id: String,
    pub state: IngestState,
    /// Why the run ended (`StreamError` only).
    pub reason: Option<String>,
    /// ffmpeg run number, from 1.
    pub run: u64,
    /// UTC ms.
    pub at_ms: i64,
}

/// Receives state changes, on the camera's supervisor thread; must not block for long.
pub type EventSink = Arc<dyn Fn(IngestEvent) + Send + Sync>;

/// Why a run ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunEnd {
    Exited {
        status: String,
        last_line: Option<String>,
    },
    InputLost,
    TimestampJumps,
    Stalled(Duration),
    SpawnFailed(String),
    Stopped,
}

impl fmt::Display for RunEnd {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Exited {
                status,
                last_line: Some(line),
            } => write!(f, "ffmpeg exited ({status}): {line}"),
            Self::Exited { status, .. } => write!(f, "ffmpeg exited ({status})"),
            Self::InputLost => f.write_str("rtsp input lost (Failed reading RTSP data)"),
            Self::TimestampJumps => f.write_str("timestamp jumps (stream resumed)"),
            Self::Stalled(d) => write!(f, "no frame for {} s", d.as_secs()),
            Self::SpawnFailed(e) => write!(f, "ffmpeg spawn failed: {e}"),
            Self::Stopped => f.write_str("stopped"),
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct StopSignal {
    stopped: Mutex<bool>,
    cv: Condvar,
}

impl StopSignal {
    pub(crate) fn stop(&self) {
        *self.stopped.lock().unwrap_or_else(PoisonError::into_inner) = true;
        self.cv.notify_all();
    }

    /// Sleeps up to `timeout`; true when stopped.
    pub(crate) fn wait(&self, timeout: Duration) -> bool {
        let g = self.stopped.lock().unwrap_or_else(PoisonError::into_inner);
        let (g, _) = self
            .cv
            .wait_timeout_while(g, timeout, |stopped| !*stopped)
            .unwrap_or_else(PoisonError::into_inner);
        *g
    }
}

/// A running camera ingest. Dropping it stops it too.
pub struct CameraIngest {
    camera_id: String,
    stop: Arc<StopSignal>,
    thread: Option<JoinHandle<()>>,
    stats: Arc<IngestStats>,
    mailbox: Arc<Mailbox>,
    control: Arc<SamplerControl>,
}

impl fmt::Debug for CameraIngest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CameraIngest")
            .field("camera_id", &self.camera_id)
            .field("running", &self.thread.is_some())
            .finish_non_exhaustive()
    }
}

struct Ctx {
    config: IngestConfig,
    stop: Arc<StopSignal>,
    stats: Arc<IngestStats>,
    mailbox: Arc<Mailbox>,
    control: Arc<SamplerControl>,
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

impl CameraIngest {
    /// Starts supervising ffmpeg for one camera. Frames go to `mailbox`; `control` switches
    /// the sampler between idle and active; `sink` gets every state change.
    pub fn start(
        config: IngestConfig,
        mailbox: Arc<Mailbox>,
        control: Arc<SamplerControl>,
        sink: EventSink,
    ) -> std::io::Result<Self> {
        let stop = Arc::new(StopSignal::default());
        let stats = Arc::new(IngestStats::default());
        let camera_id = config.camera_id.clone();
        let ctx = Ctx {
            config,
            stop: Arc::clone(&stop),
            stats: Arc::clone(&stats),
            mailbox: Arc::clone(&mailbox),
            control: Arc::clone(&control),
            sink,
        };
        let thread = thread::Builder::new()
            .name(format!("ingest-{camera_id}"))
            .spawn(move || supervise(&ctx))?;
        Ok(Self {
            camera_id,
            stop,
            thread: Some(thread),
            stats,
            mailbox,
            control,
        })
    }

    pub fn camera_id(&self) -> &str {
        &self.camera_id
    }

    pub fn mailbox(&self) -> &Arc<Mailbox> {
        &self.mailbox
    }

    pub fn control(&self) -> &Arc<SamplerControl> {
        &self.control
    }

    pub fn stats(&self) -> StatsSnapshot {
        self.stats.snapshot(&self.mailbox)
    }

    /// Kills ffmpeg and returns once it has exited and every ingest thread of this camera has
    /// ended. Blocking (well under a second); call it from a blocking context.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.stop.stop();
        if let Some(t) = self.thread.take()
            && t.join().is_err()
        {
            tracing::error!(camera = %self.camera_id, "ingest supervisor thread panicked");
        }
    }
}

impl Drop for CameraIngest {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn supervise(ctx: &Ctx) {
    let timing = ctx.config.timing;
    let mut backoff = timing.backoff_initial;
    let mut run: u64 = 0;
    let mut command = ctx.config.command.clone();
    loop {
        run += 1;
        ctx.emit(IngestState::Starting, None, run);
        let (end, healthy_for, hw_chain_failed) = run_once(ctx, &command, run);
        if end == RunEnd::Stopped {
            break;
        }
        if hw_chain_failed && let Some(args) = command.fallback_args.take() {
            // Once per ingest: the GPU chain will not start on this ffmpeg or stream.
            tracing::warn!(
                camera = %ctx.config.camera_id,
                run,
                reason = %end,
                "GPU scale chain failed to start; falling back to the software scale"
            );
            command.args = args;
        }
        ctx.stats.decode_restarts.fetch_add(1, Ordering::Relaxed);
        let reason = end.to_string();
        tracing::warn!(camera = %ctx.config.camera_id, run, %reason, "camera ingest restarting");
        ctx.emit(IngestState::StreamError, Some(reason), run);
        let (delay, next) = timing.backoff_step(backoff, healthy_for);
        if ctx.stop.wait(delay) {
            break;
        }
        backoff = next;
    }
    ctx.emit(IngestState::Stopped, None, run);
}

pub(crate) fn millis(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

/// The only variables ffmpeg inherits (never the daemon token or other secrets).
const CHILD_ENV_KEEP: [&str; 5] = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"];

pub(crate) fn child_env() -> Vec<(&'static str, std::ffi::OsString)> {
    CHILD_ENV_KEEP
        .iter()
        .filter_map(|k| std::env::var_os(k).map(|v| (*k, v)))
        .collect()
}

/// One ffmpeg run. Returns why it ended and how long it delivered frames.
/// How long the reader and stderr threads may take to see EOF after ffmpeg has exited before
/// the supervisor leaves them behind (a pipe end leaked into another process keeps them waiting
/// until that process exits).
pub const JOIN_AFTER_EXIT: Duration = Duration::from_secs(1);

static SPAWN_LOCK: Mutex<()> = Mutex::new(());

/// Runs `spawn` while no other ingest spawns, so no child inherits another child's pipes.
pub fn spawn_serialised<T>(spawn: impl FnOnce() -> T) -> T {
    let _guard = SPAWN_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    spawn()
}

/// A helper thread that reports when it has finished.
pub(crate) struct Helper {
    handle: JoinHandle<()>,
    done: mpsc::Receiver<()>,
}

impl Helper {
    pub(crate) fn spawn(name: String, f: impl FnOnce() + Send + 'static) -> std::io::Result<Self> {
        let (tx, done) = mpsc::channel();
        let handle = thread::Builder::new().name(name).spawn(move || {
            f();
            let _ = tx.send(());
        })?;
        Ok(Self { handle, done })
    }

    /// Joins the thread if it ends within `timeout`; otherwise leaves it running (logged).
    pub(crate) fn join_within(self, timeout: Duration, camera: &str) {
        match self.done.recv_timeout(timeout) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                let _ = self.handle.join();
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let name = self.handle.thread().name().unwrap_or("?").to_owned();
                tracing::warn!(camera, thread = %name, "ingest thread still waiting for EOF after ffmpeg exited; left behind");
            }
        }
    }
}

/// The third value is true when stderr reported a filter/hwaccel setup failure
/// ([`LineKind::HwChain`]) and the run delivered no frame.
fn run_once(ctx: &Ctx, spec: &CommandSpec, run: u64) -> (RunEnd, Duration, bool) {
    let camera = ctx.config.camera_id.as_str();
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .env_clear()
        .envs(child_env())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // `From<Command>` keeps our arguments as they are (no `-loglevel level+info`).
    let mut child = match spawn_serialised(|| FfmpegCommand::from(cmd).spawn()) {
        Ok(c) => c,
        Err(e) => return (RunEnd::SpawnFailed(e.to_string()), Duration::ZERO, false),
    };
    drop(child.take_stdin());
    let (Some(stdout), Some(stderr)) = (child.take_stdout(), child.take_stderr()) else {
        let _ = child.kill();
        let _ = child.wait();
        return (
            RunEnd::SpawnFailed("stdio not piped".into()),
            Duration::ZERO,
            false,
        );
    };

    let started = Instant::now();
    let (verdict_tx, verdict_rx) = mpsc::channel::<RunEnd>();
    let last_line = Arc::new(Mutex::new(None::<String>));
    let hw_chain = Arc::new(AtomicBool::new(false));

    let mut reader = FrameReader::new(
        run,
        spec.output,
        ctx.config.sampler,
        Arc::clone(&ctx.control),
        Arc::clone(&ctx.mailbox),
        Arc::clone(&ctx.stats),
    );
    let reader_thread = Helper::spawn(format!("ingest-{camera}-read"), move || {
        if let Err(e) = reader.run(stdout) {
            tracing::debug!(error = %e, "ffmpeg stdout read ended");
        }
    });
    let stderr_thread = {
        let camera = camera.to_owned();
        let last_line = Arc::clone(&last_line);
        let hw_chain = Arc::clone(&hw_chain);
        let timing = ctx.config.timing;
        Helper::spawn(format!("ingest-{camera}-log"), move || {
            drain_stderr(&camera, stderr, &timing, &last_line, &hw_chain, &verdict_tx);
        })
    };

    let mut end = match (&reader_thread, &stderr_thread) {
        (Ok(_), Ok(_)) => watch(ctx, run, &mut child, &verdict_rx, started),
        (Err(e), _) | (_, Err(e)) => (RunEnd::SpawnFailed(format!("thread: {e}")), None),
    };
    // ffmpeg reads a network stream and writes a pipe: nothing to flush, kill is fine.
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
    let hw_chain_failed = end.1.is_none() && hw_chain.load(Ordering::Relaxed);
    (end.0, healthy_for, hw_chain_failed)
}

/// Polls until the run must end. Returns the reason and when the first frame arrived.
fn watch(
    ctx: &Ctx,
    run: u64,
    child: &mut ffmpeg_sidecar::child::FfmpegChild,
    verdicts: &mpsc::Receiver<RunEnd>,
    started: Instant,
) -> (RunEnd, Option<Instant>) {
    let timing = &ctx.config.timing;
    let mut last_count = ctx.stats.frames_decoded.load(Ordering::Relaxed);
    let mut last_progress = started;
    let mut first_frame: Option<Instant> = None;
    loop {
        if ctx.stop.wait(timing.poll) {
            return (RunEnd::Stopped, first_frame);
        }
        if let Ok(v) = verdicts.try_recv() {
            return (v, first_frame);
        }
        match child.as_inner_mut().try_wait() {
            Ok(Some(status)) => {
                let status = status.to_string();
                return (
                    RunEnd::Exited {
                        status,
                        last_line: None,
                    },
                    first_frame,
                );
            }
            Ok(None) => {}
            Err(e) => {
                return (
                    RunEnd::Exited {
                        status: e.to_string(),
                        last_line: None,
                    },
                    first_frame,
                );
            }
        }
        let count = ctx.stats.frames_decoded.load(Ordering::Relaxed);
        if count == last_count {
            if last_progress.elapsed() >= timing.stall {
                return (RunEnd::Stalled(timing.stall), first_frame);
            }
        } else {
            last_count = count;
            last_progress = Instant::now();
            if first_frame.is_none() {
                first_frame = Some(last_progress);
                ctx.emit(IngestState::Analysing, None, run);
            }
        }
    }
}

const MAX_LINE: usize = 300;

pub(crate) fn drain_stderr(
    camera: &str,
    stderr: ChildStderr,
    timing: &SupervisorTiming,
    last_line: &Mutex<Option<String>>,
    hw_chain: &AtomicBool,
    verdicts: &Sender<RunEnd>,
) {
    let started = Instant::now();
    let mut limiter = LineLimiter::default();
    let mut jumps = JumpCounter::new(millis(timing.jump_window));
    let mut reader = BufReader::new(stderr);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let text = String::from_utf8_lossy(&buf);
        for line in text
            .split(['\r', '\n'])
            .map(str::trim)
            .filter(|l| !l.is_empty())
        {
            let line = redact_url(&truncate(line, MAX_LINE));
            let now = millis(started.elapsed());
            for e in limiter.push(&line, now) {
                log_line(camera, e);
            }
            match classify(&line) {
                LineKind::InputLost => {
                    let _ = verdicts.send(RunEnd::InputLost);
                }
                LineKind::TimestampJump => {
                    if jumps.record(now) >= timing.jump_limit
                        && started.elapsed() >= timing.jump_min_age
                    {
                        let _ = verdicts.send(RunEnd::TimestampJumps);
                    }
                }
                LineKind::HwChain => hw_chain.store(true, Ordering::Relaxed),
                LineKind::Other => {}
            }
            *last_line.lock().unwrap_or_else(PoisonError::into_inner) = Some(line);
        }
    }
    for e in limiter.flush() {
        log_line(camera, e);
    }
}

fn truncate(line: &str, max: usize) -> String {
    match line.char_indices().nth(max) {
        Some((i, _)) => format!("{}...", &line[..i]),
        None => line.to_owned(),
    }
}

fn log_line(camera: &str, e: Emit) {
    match e {
        Emit::Line(line) => tracing::warn!(camera, "ffmpeg: {line}"),
        Emit::Repeated { sample, count } => {
            tracing::warn!(camera, repeated = count, "ffmpeg (repeated): {sample}");
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::frame::SUB_OUTPUT;

    const FRAME_BYTES: usize = SUB_OUTPUT.frame_bytes();

    type Events = Arc<Mutex<Vec<IngestEvent>>>;

    #[test]
    fn child_env_is_an_allowlist() {
        let names: Vec<_> = child_env().into_iter().map(|(k, _)| k).collect();
        assert!(names.iter().all(|k| CHILD_ENV_KEEP.contains(k)));
        assert!(!names.contains(&"DD_DAEMON_TOKEN"));
    }

    #[test]
    fn spawned_child_does_not_see_the_token() {
        let out = {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "printf '%s' \"${DD_DAEMON_TOKEN:-unset}\""])
                .env("DD_DAEMON_TOKEN", "secret-token-value")
                .env_clear()
                .envs(child_env());
            cmd.output().unwrap()
        };
        assert_eq!(String::from_utf8_lossy(&out.stdout), "unset");
    }

    fn timing() -> SupervisorTiming {
        SupervisorTiming {
            stall: Duration::from_secs(30),
            backoff_initial: Duration::from_millis(50),
            backoff_max: Duration::from_millis(200),
            poll: Duration::from_millis(20),
            ..SupervisorTiming::default()
        }
    }

    fn sh(script: &str, timing: SupervisorTiming) -> (CameraIngest, Events) {
        start(
            CommandSpec {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                output: SUB_OUTPUT,
                fallback_args: None,
            },
            timing,
        )
    }

    fn start(command: CommandSpec, timing: SupervisorTiming) -> (CameraIngest, Events) {
        let events: Events = Arc::default();
        let sink: EventSink = {
            let events = Arc::clone(&events);
            Arc::new(move |e| events.lock().unwrap().push(e))
        };
        let ingest = CameraIngest::start(
            IngestConfig {
                camera_id: "cam".into(),
                command,
                sampler: SamplerConfig::default(),
                timing,
            },
            Arc::new(Mailbox::new()),
            Arc::new(SamplerControl::default()),
            sink,
        )
        .unwrap();
        (ingest, events)
    }

    fn wait_for(events: &Events, what: impl Fn(&[IngestEvent]) -> bool) -> Vec<IngestEvent> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let snapshot = events.lock().unwrap().clone();
            if what(&snapshot) {
                return snapshot;
            }
            assert!(
                Instant::now() < deadline,
                "timed out; events: {snapshot:#?}"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn errors(events: &[IngestEvent]) -> Vec<String> {
        events
            .iter()
            .filter(|e| e.state == IngestState::StreamError)
            .filter_map(|e| e.reason.clone())
            .collect()
    }

    #[test]
    fn restarts_on_failed_reading_rtsp_data_although_ffmpeg_keeps_running() {
        let (ingest, events) = sh(
            "echo '[rtsp @ 0x1] Failed reading RTSP data: Operation timed out' >&2; exec sleep 30",
            timing(),
        );
        let ev = wait_for(&events, |e| errors(e).len() >= 2);
        assert!(errors(&ev)[0].contains("rtsp input lost"));
        assert_eq!(ev[0].state, IngestState::Starting);
        assert!(ingest.stats().decode_restarts >= 2);
        let t = Instant::now();
        ingest.stop();
        assert!(t.elapsed() < Duration::from_secs(2));
        let ev = events.lock().unwrap().clone();
        assert_eq!(ev.last().unwrap().state, IngestState::Stopped);
    }

    #[test]
    fn restarts_when_no_frame_arrives() {
        let t = SupervisorTiming {
            stall: Duration::from_millis(200),
            ..timing()
        };
        let (ingest, events) = sh("exec sleep 30", t);
        let ev = wait_for(&events, |e| !errors(e).is_empty());
        assert!(errors(&ev)[0].starts_with("no frame for"));
        ingest.stop();
    }

    #[test]
    fn exit_reason_carries_the_last_stderr_line() {
        let (ingest, events) = sh("echo 'Connection refused' >&2; exit 3", timing());
        let ev = wait_for(&events, |e| !errors(e).is_empty());
        let reason = &errors(&ev)[0];
        assert!(reason.contains('3'), "{reason}");
        assert!(reason.ends_with("Connection refused"), "{reason}");
        ingest.stop();
    }

    #[test]
    fn spawn_failure_is_a_stream_error() {
        let (ingest, events) = start(
            CommandSpec {
                program: "/nonexistent/ffmpeg".into(),
                args: vec![],
                output: SUB_OUTPUT,
                fallback_args: None,
            },
            timing(),
        );
        let ev = wait_for(&events, |e| errors(e).len() >= 2);
        assert!(errors(&ev)[0].starts_with("ffmpeg spawn failed"));
        ingest.stop();
    }

    #[test]
    fn frames_switch_to_analysing_and_reach_the_mailbox() {
        let script = format!("head -c {} /dev/zero; exec sleep 30", FRAME_BYTES * 3);
        let (ingest, events) = sh(&script, timing());
        wait_for(&events, |e| {
            e.iter().any(|e| e.state == IngestState::Analysing)
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while ingest.stats().frames_decoded < 3 {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        let s = ingest.stats();
        assert_eq!(
            (s.frames_decoded, s.frames_forwarded, s.frames_dropped),
            (3, 2, 1)
        );
        assert_eq!(ingest.mailbox().take().unwrap().frame_num, 2);
        assert_eq!(errors(&events.lock().unwrap()), Vec::<String>::new());
        ingest.stop();
    }

    #[test]
    fn a_gpu_chain_that_fails_to_start_switches_to_the_fallback_once() {
        let fallback = format!("head -c {} /dev/zero; exec sleep 30", FRAME_BYTES * 3);
        let (ingest, events) = start(
            CommandSpec {
                program: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "echo \"[AVFilterGraph @ 0x1] No such filter: 'scale_vt'\" >&2; exit 8".into(),
                ],
                output: SUB_OUTPUT,
                fallback_args: Some(vec!["-c".into(), fallback]),
            },
            timing(),
        );
        wait_for(&events, |e| {
            e.iter().any(|e| e.state == IngestState::Analysing)
        });
        let ev = events.lock().unwrap().clone();
        let errs = errors(&ev);
        assert_eq!(errs.len(), 1, "{ev:#?}");
        assert!(errs[0].contains("scale_vt"), "{}", errs[0]);
        ingest.stop();
    }

    #[test]
    fn other_start_failures_keep_the_primary_command() {
        // Not a filter/hwaccel line: the fallback must not be taken (it would deliver frames).
        let fallback = format!("head -c {} /dev/zero; exec sleep 30", FRAME_BYTES * 3);
        let (ingest, events) = start(
            CommandSpec {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "echo '404 Not Found' >&2; exit 1".into()],
                output: SUB_OUTPUT,
                fallback_args: Some(vec!["-c".into(), fallback]),
            },
            timing(),
        );
        let ev = wait_for(&events, |e| errors(e).len() >= 3);
        assert!(!ev.iter().any(|e| e.state == IngestState::Analysing));
        assert_eq!(ingest.stats().frames_decoded, 0);
        ingest.stop();
    }

    #[test]
    fn stop_interrupts_the_backoff() {
        let t = SupervisorTiming {
            backoff_initial: Duration::from_secs(60),
            ..timing()
        };
        let (ingest, events) = sh("exit 1", t);
        wait_for(&events, |e| !errors(e).is_empty());
        let started = Instant::now();
        ingest.stop();
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn stop_does_not_wait_for_a_process_that_holds_the_pipes() {
        // A leaked pipe end: a grandchild keeps ffmpeg's stdout and stderr open after the
        // child itself is killed. stop() must still return (daemon shutdown hang, task #97).
        let (ingest, events) = sh("sleep 4 & sleep 30", timing());
        wait_for(&events, |e| {
            e.iter().any(|e| e.state == IngestState::Starting)
        });
        thread::sleep(Duration::from_millis(100));
        let started = Instant::now();
        ingest.stop();
        let took = started.elapsed();
        assert!(took < JOIN_AFTER_EXIT + Duration::from_secs(1), "{took:?}");
    }

    /// The soft open-file limit, as a child shell reports it (`None` when unlimited or
    /// unknown).
    #[cfg(target_os = "macos")]
    fn open_file_limit() -> Option<usize> {
        let out = Command::new("/bin/sh")
            .args(["-c", "ulimit -n"])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout).trim().parse().ok()
    }

    // The leak is a macOS spawn race; Linux CI skips this heavy stress test.
    #[cfg(target_os = "macos")]
    #[test]
    fn serialised_spawns_do_not_leak_pipes_into_each_other() {
        // Unserialised, on macOS a `true` spawned while a holder thread spawns a `sleep` can
        // hand its stdout write end to that `sleep`, and reading it to EOF then waits for the
        // sleep to exit; a spawn can also fail with EBADF. Robust on a loaded machine:
        // - a leaked read waits about HOLD, a read only counts as slow past HOLD / 2;
        // - holders reap their children and keep at most HOLDERS x LIVE of them, far below
        //   the per-user process limit (the old version kept every child and filled the
        //   process table, so a spawn could fail with EAGAIN; one that does is retried);
        // - many open descriptors (each exec has to close them) widen the race, so it shows
        //   without needing a high spawn rate.
        // Runs for BUDGET, or until the first failure.
        const HOLD: Duration = Duration::from_secs(3);
        const HOLDERS: usize = 6;
        const LIVE: usize = 200;
        const BUDGET: Duration = Duration::from_secs(10);
        let fds = open_file_limit().map_or(8_000, |n| (n * 3 / 4).min(8_000));
        let _open: Vec<std::fs::File> = (0..fds)
            .map_while(|_| std::fs::File::open("/dev/null").ok())
            .collect();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let holders: Vec<_> = (0..HOLDERS)
            .map(|_| {
                let stop = Arc::clone(&stop);
                thread::spawn(move || {
                    let mut children: Vec<std::process::Child> = Vec::new();
                    while !stop.load(Ordering::Relaxed) {
                        children.retain_mut(|c| matches!(c.try_wait(), Ok(None)));
                        if children.len() >= LIVE {
                            thread::sleep(Duration::from_millis(1));
                            continue;
                        }
                        let child = spawn_serialised(|| {
                            Command::new("/bin/sleep")
                                .arg(HOLD.as_secs().to_string())
                                .stdin(Stdio::piped())
                                .stdout(Stdio::piped())
                                .stderr(Stdio::piped())
                                .spawn()
                        });
                        if let Ok(mut child) = child {
                            // Only the child's copies matter; close ours.
                            drop((child.stdin.take(), child.stdout.take(), child.stderr.take()));
                            children.push(child);
                        }
                    }
                    for mut c in children {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                })
            })
            .collect();
        let started = Instant::now();
        let mut failure = None;
        while failure.is_none() && started.elapsed() < BUDGET {
            let spawned = spawn_serialised(|| {
                Command::new("/usr/bin/true")
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
            });
            let mut child = match spawned {
                Ok(child) => child,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                    continue;
                }
                Err(e) => {
                    failure = Some(format!("spawn failed: {e}"));
                    break;
                }
            };
            let mut out = child.stdout.take().unwrap();
            let read_started = Instant::now();
            let mut buf = Vec::new();
            std::io::Read::read_to_end(&mut out, &mut buf).unwrap();
            let _ = child.wait();
            let took = read_started.elapsed();
            if took > HOLD / 2 {
                failure = Some(format!("a read waited {took:?} for another child"));
            }
        }
        stop.store(true, Ordering::Relaxed);
        for h in holders {
            h.join().unwrap();
        }
        assert_eq!(failure, None);
    }

    #[test]
    fn backoff_doubles_caps_and_resets_after_a_healthy_run() {
        let t = SupervisorTiming::default();
        let s = Duration::from_secs;
        assert_eq!(t.backoff_step(s(1), s(0)), (s(1), s(2)));
        assert_eq!(t.backoff_step(s(16), s(29)), (s(16), s(20)));
        assert_eq!(t.backoff_step(s(20), s(0)), (s(20), s(20)));
        assert_eq!(t.backoff_step(s(20), s(30)), (s(1), s(2)));
    }

    #[test]
    fn long_lines_are_truncated() {
        assert_eq!(truncate("abcdef", 3), "abc...");
        assert_eq!(truncate("abc", 3), "abc");
    }
}
