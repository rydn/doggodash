//! `bark-replay`: runs recorded audio through the live analyser, offline, for threshold sweeps.
//!
//! ```text
//! bark-replay --model F --sha256 H [--head F --head-sha256 H] [--tone HZ]
//!             [--thresholds bark=0.35,howl=0.3,...] [--kinds bark,howl,...] [--gate-dbfs -50]
//!             [--windows] [--ffmpeg PATH] --input list.json
//! ```
//! `list.json` is `[{"file": "…", "startMs": 1733300000000}, …]` (relative paths are resolved
//! against the list's directory). Each file is decoded with ffmpeg to 16 kHz mono s16 and fed
//! through the same [`Analyser`] the daemon uses, in `startMs` order. A file that starts within
//! 1 s of where the previous one ended continues the same run (recordings are segmented);
//! otherwise it starts a new run, and a gap of 5 s or more ends an open episode (stream lost).
//! Any episode still open at the end of the input ends with reason `shutdown`.
//!
//! Output is JSON lines on stdout: one `{"type":"tagger",…}` line, then `{"type":"episode",…}`
//! per episode (the fields of `bark.end`), plus `{"type":"window",…}` per window with
//! `--windows`. `--tone HZ` uses the tone fake instead of `YAMNet` (synthetic test audio only).
//!
//! Use it on spans that are not held out. Recordings are AAC while the live input is G.711
//! A-law, so replay scores differ slightly from live ones.

use std::collections::BTreeMap;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::Arc;

use dd_audio::analyser::{Analyser, PendingPatch};
use dd_audio::dsp::{GateParams, MelSpec, Patch, SAMPLE_RATE};
use dd_audio::episode::{EndReason, EpisodeEvent, EpisodeParams, KindThresholds};
use dd_audio::model::{
    HeadConfig, Kind, MAX_BATCH, Tagger, ToneTagger, YamnetConfig, YamnetTagger,
};
use serde::Deserialize;
use serde_json::{Value, json};

/// 100 ms of 16 kHz s16 mono, like the live reader.
const CHUNK_BYTES: usize = 3200;
/// A file starting within this of the previous file's end continues the run.
const CONTINUITY_MS: i64 = 1000;

const USAGE: &str = "usage: bark-replay (--model F --sha256 H [--head F --head-sha256 H] | --tone HZ) \
[--thresholds bark=0.35,...] [--kinds bark,howl,...] [--gate-dbfs -50] [--windows] \
[--ffmpeg PATH] --input list.json";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InputFile {
    file: PathBuf,
    start_ms: i64,
}

#[derive(Debug, Default)]
struct Args {
    model: Option<PathBuf>,
    sha256: Option<String>,
    head: Option<PathBuf>,
    head_sha256: Option<String>,
    tone_hz: Option<f32>,
    thresholds: KindThresholds,
    kinds: Option<Vec<Kind>>,
    gate_dbfs: Option<f32>,
    windows: bool,
    ffmpeg: Option<PathBuf>,
    input: Option<PathBuf>,
}

fn parse_args(argv: impl IntoIterator<Item = String>) -> Result<Args, String> {
    let mut parsed = Args::default();
    let mut it = argv.into_iter();
    while let Some(flag) = it.next() {
        if flag == "--windows" {
            parsed.windows = true;
            continue;
        }
        if flag == "--help" || flag == "-h" {
            return Err(USAGE.to_owned());
        }
        let value = it
            .next()
            .ok_or_else(|| format!("{flag} needs a value\n{USAGE}"))?;
        match flag.as_str() {
            "--model" => parsed.model = Some(value.into()),
            "--sha256" => parsed.sha256 = Some(value),
            "--head" => parsed.head = Some(value.into()),
            "--head-sha256" => parsed.head_sha256 = Some(value),
            "--tone" => parsed.tone_hz = Some(parse_f32(&flag, &value)?),
            "--thresholds" => parsed.thresholds = parse_thresholds(&value)?,
            "--kinds" => parsed.kinds = Some(parse_kinds(&value)?),
            "--gate-dbfs" => parsed.gate_dbfs = Some(parse_f32(&flag, &value)?),
            "--ffmpeg" => parsed.ffmpeg = Some(value.into()),
            "--input" => parsed.input = Some(value.into()),
            other => return Err(format!("unknown argument {other:?}\n{USAGE}")),
        }
    }
    if parsed.input.is_none() {
        return Err(format!("--input is required\n{USAGE}"));
    }
    match (&parsed.model, &parsed.sha256, parsed.tone_hz) {
        (Some(_), Some(_), None) | (None, None, Some(_)) => {}
        _ => return Err(format!("give --model and --sha256, or --tone\n{USAGE}")),
    }
    if parsed.head.is_some() != parsed.head_sha256.is_some() {
        return Err("--head and --head-sha256 go together".to_owned());
    }
    Ok(parsed)
}

fn parse_f32(flag: &str, value: &str) -> Result<f32, String> {
    value
        .parse::<f32>()
        .ok()
        .filter(|v| v.is_finite())
        .ok_or_else(|| format!("{flag}: {value:?} is not a number"))
}

/// `bark=0.35,howl=0.3`: the kinds not given keep their defaults.
fn parse_thresholds(value: &str) -> Result<KindThresholds, String> {
    let mut t = KindThresholds::default();
    for part in value.split(',').filter(|p| !p.is_empty()) {
        let (kind, score) = part
            .split_once('=')
            .ok_or_else(|| format!("--thresholds: {part:?} is not kind=score"))?;
        let kind = Kind::parse(kind.trim()).ok_or_else(|| format!("unknown kind {kind:?}"))?;
        let score = parse_f32("--thresholds", score.trim())?;
        if !(0.0..=1.0).contains(&score) {
            return Err(format!("--thresholds: {kind} {score} is outside 0..1"));
        }
        t.set(kind, score);
    }
    Ok(t)
}

fn parse_kinds(value: &str) -> Result<Vec<Kind>, String> {
    let mut kinds = Vec::new();
    for name in value.split(',').filter(|p| !p.is_empty()) {
        let kind = Kind::parse(name.trim()).ok_or_else(|| format!("unknown kind {name:?}"))?;
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    if kinds.is_empty() {
        return Err("--kinds needs at least one kind".to_owned());
    }
    Ok(kinds)
}

fn load_tagger(args: &Args) -> Result<Box<dyn Tagger>, String> {
    if let Some(hz) = args.tone_hz {
        return Ok(Box::new(ToneTagger::new(hz)));
    }
    let (Some(path), Some(sha256)) = (&args.model, &args.sha256) else {
        return Err(USAGE.to_owned());
    };
    let head = match (&args.head, &args.head_sha256) {
        (Some(path), Some(sha256)) => Some(HeadConfig {
            path: path.clone(),
            sha256: sha256.clone(),
        }),
        _ => None,
    };
    let tagger = YamnetTagger::load(&YamnetConfig {
        path: path.clone(),
        sha256: sha256.clone(),
        head,
        intra_threads: 0,
        ep: dd_vision::session::Ep::Cpu,
    })
    .map_err(|e| e.to_string())?;
    Ok(Box::new(tagger))
}

fn read_input(path: &Path) -> Result<Vec<InputFile>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    let mut files: Vec<InputFile> =
        serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    let base = path.parent().unwrap_or_else(|| Path::new("."));
    for f in &mut files {
        if f.file.is_relative() {
            f.file = base.join(&f.file);
        }
    }
    files.sort_by_key(|f| f.start_ms);
    Ok(files)
}

struct Replay<W: Write> {
    analyser: Analyser,
    tagger: Box<dyn Tagger>,
    ready: Vec<PendingPatch>,
    events: Vec<EpisodeEvent>,
    windows: bool,
    out: W,
}

impl<W: Write> Replay<W> {
    fn line(&mut self, value: &Value) -> Result<(), String> {
        serde_json::to_writer(&mut self.out, value).map_err(|e| e.to_string())?;
        self.out.write_all(b"\n").map_err(|e| e.to_string())
    }

    /// Scores the pending patches (batches of `MAX_BATCH`) and writes what came out.
    fn drain(&mut self) -> Result<(), String> {
        let ready = std::mem::take(&mut self.ready);
        let infer: Vec<&Patch> = ready.iter().filter(|p| p.infer).map(|p| &p.patch).collect();
        let mut scores = Vec::with_capacity(infer.len());
        for batch in infer.chunks(MAX_BATCH) {
            scores.extend(self.tagger.infer(batch).map_err(|e| e.to_string())?);
        }
        let mut scores = scores.into_iter();
        for p in &ready {
            let s = if p.infer { scores.next() } else { None };
            self.analyser.on_scores(p.seq, s, &mut self.events);
            if self.windows
                && let Some(w) = self.analyser.last_window().copied()
            {
                self.line(&json!({
                    "type": "window",
                    "startMs": w.start_ms,
                    "bark": w.scores.bark,
                    "howl": w.scores.howl,
                    "whine": w.scores.whine,
                    "growl": w.scores.growl,
                    "dog": w.scores.dog,
                    "gated": w.gated,
                    "onsets": w.onsets,
                    "peakDb": w.peak_db,
                }))?;
            }
            self.flush_events()?;
        }
        Ok(())
    }

    fn flush_events(&mut self) -> Result<(), String> {
        for event in std::mem::take(&mut self.events) {
            if let EpisodeEvent::Ended(summary) = event {
                let mut value = serde_json::to_value(&summary).map_err(|e| e.to_string())?;
                if let Value::Object(map) = &mut value {
                    map.insert("type".to_owned(), json!("episode"));
                    map.insert("tagger".to_owned(), json!(self.tagger.info().name));
                    map.insert(
                        "headVersion".to_owned(),
                        json!(self.tagger.info().head.as_ref().map(|h| h.version)),
                    );
                }
                self.line(&value)?;
            }
        }
        Ok(())
    }

    /// Decodes one file and feeds it; returns the number of samples.
    fn file(
        &mut self,
        ffmpeg: &Path,
        file: &Path,
        start_ms: i64,
        new_run: bool,
    ) -> Result<u64, String> {
        let mut child = Command::new(ffmpeg)
            .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-i"])
            .arg(file)
            .args([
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
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| format!("starting {}: {e}", ffmpeg.display()))?;
        let mut stdout = child.stdout.take().ok_or("ffmpeg has no stdout")?;
        let mut buf = vec![0u8; CHUNK_BYTES];
        let mut samples: Vec<i16> = Vec::with_capacity(CHUNK_BYTES / 2);
        let mut total: u64 = 0;
        let mut discontinuity = new_run;
        loop {
            let n = read_full(&mut stdout, &mut buf)
                .map_err(|e| format!("reading ffmpeg output for {}: {e}", file.display()))?;
            if n < 2 {
                break;
            }
            samples.clear();
            samples.extend(
                buf[..n - n % 2]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|&b| i16::from_le_bytes(b)),
            );
            let offset_ms = i64::try_from(total * 1000 / u64::from(SAMPLE_RATE)).unwrap_or(0);
            self.analyser.push_chunk(
                start_ms + offset_ms,
                &samples,
                discontinuity,
                &mut self.ready,
                &mut self.events,
            );
            discontinuity = false;
            total += samples.len() as u64;
            self.drain()?;
            if n < CHUNK_BYTES {
                break;
            }
        }
        let status = child
            .wait()
            .map_err(|e| format!("waiting for ffmpeg: {e}"))?;
        if !status.success() {
            return Err(format!("ffmpeg failed on {} ({status})", file.display()));
        }
        Ok(total)
    }
}

/// Reads until `buf` is full or the stream ends; returns the bytes read.
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match r.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(filled)
}

fn run(args: &Args) -> Result<(), String> {
    let files = read_input(args.input.as_deref().unwrap_or(Path::new("list.json")))?;
    let tagger = load_tagger(args)?;
    let gate = GateParams {
        gate_dbfs: args.gate_dbfs.unwrap_or(GateParams::default().gate_dbfs),
        ..GateParams::default()
    };
    let params = EpisodeParams {
        thresholds: args.thresholds,
        kinds: args.kinds.clone().unwrap_or_else(|| Kind::ALL.to_vec()),
        ..EpisodeParams::default()
    };
    let ffmpeg = args
        .ffmpeg
        .clone()
        .unwrap_or_else(|| PathBuf::from("ffmpeg"));
    let mut replay = Replay {
        analyser: Analyser::new("replay", Arc::new(MelSpec::yamnet()), gate, params),
        tagger,
        ready: Vec::new(),
        events: Vec::new(),
        windows: args.windows,
        out: BufWriter::new(std::io::stdout().lock()),
    };
    let info = replay.tagger.info().clone();
    let thresholds: BTreeMap<&str, f32> = Kind::ALL
        .iter()
        .map(|&k| (k.as_str(), args.thresholds.get(k)))
        .collect();
    replay.line(&json!({
        "type": "tagger",
        "name": info.name,
        "sha256": info.sha256,
        "headVersion": info.head.as_ref().map(|h| h.version),
        "headSha256": info.head.as_ref().map(|h| h.sha256.clone()),
        "thresholds": thresholds,
        "gateDbfs": gate.gate_dbfs,
    }))?;
    let mut expected_ms: Option<i64> = None;
    for f in &files {
        let new_run = expected_ms.is_none_or(|e| (f.start_ms - e).abs() > CONTINUITY_MS);
        let samples = replay.file(&ffmpeg, &f.file, f.start_ms, new_run)?;
        let duration_ms = i64::try_from(samples * 1000 / u64::from(SAMPLE_RATE)).unwrap_or(0);
        expected_ms = Some(f.start_ms + duration_ms);
    }
    replay
        .analyser
        .finish(EndReason::Shutdown, &mut replay.events);
    replay.flush_events()?;
    replay.out.flush().map_err(|e| e.to_string())
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("bark-replay: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn parses_arguments() {
        let a = parse_args(argv(
            "--model m.onnx --sha256 ab --thresholds bark=0.5,whine=0.2 --kinds bark,whine \
             --gate-dbfs -60 --windows --input l.json",
        ))
        .unwrap();
        assert_eq!(a.model, Some(PathBuf::from("m.onnx")));
        assert!((a.thresholds.bark - 0.5).abs() < 1e-6);
        assert!((a.thresholds.whine - 0.2).abs() < 1e-6);
        assert!((a.thresholds.howl - 0.3).abs() < 1e-6);
        assert_eq!(a.kinds, Some(vec![Kind::Bark, Kind::Whine]));
        assert_eq!(a.gate_dbfs, Some(-60.0));
        assert!(a.windows);
        let t = parse_args(argv("--tone 1000 --input l.json")).unwrap();
        assert_eq!(t.tone_hz, Some(1000.0));
    }

    #[test]
    fn rejects_bad_arguments() {
        for bad in [
            "--tone 1000",
            "--input l.json",
            "--model m --input l.json",
            "--model m --sha256 a --tone 1 --input l.json",
            "--tone 1000 --head h --input l.json",
            "--tone 1000 --thresholds meow=0.3 --input l.json",
            "--tone 1000 --thresholds bark=2 --input l.json",
            "--tone 1000 --kinds , --input l.json",
            "--tone x --input l.json",
            "--tone 1000 --input",
            "--frobnicate 1 --input l.json",
        ] {
            assert!(parse_args(argv(bad)).is_err(), "{bad}");
        }
    }
}
