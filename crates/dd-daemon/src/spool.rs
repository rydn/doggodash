//! The on-disk spool: at-least-once delivery of track and camera state messages to Node.
//!
//! Every spooled body gets the next persistent `seq` and is appended as one JSON envelope line
//! to `<spool_dir>/<first seq, 20 digits>.jsonl` before it is sent (one `write` per message;
//! `fsync` at most every second through [`Spool::sync`] and on shutdown). Segments rotate at
//! 8 MB. Node acks `upToSeq` after committing; whole segments at or below the ack are deleted.
//! On (re)connect everything unacked is replayed in order ([`Spool::unacked`]).
//!
//! `seq` survives restarts: the next one follows the highest seq in the remaining segments or
//! in the `seq` file, which records the last seq of every deleted segment. A torn last line
//! (crash mid-write) is cut off at start-up.
//!
//! Caps (settings `spoolMaxMb`, `spoolMaxAgeDays`): over the size cap `track.update` is not
//! spooled (counted in `dropped_updates`) while starts, ends and camera states still are;
//! segments older than the age cap are deleted whether acked or not.

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::protocol::{DaemonEnvelope, DaemonMessage, SpoolHealth};

/// Segment size at which a new file is started.
pub const ROTATE_BYTES: u64 = 8 * 1024 * 1024;
const SEQ_FILE: &str = "seq";
const MS_PER_DAY: u64 = 86_400_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpoolLimits {
    pub max_bytes: u64,
    pub max_age_ms: u64,
    pub rotate_bytes: u64,
}

impl SpoolLimits {
    pub fn new(max_mb: u32, max_age_days: u32) -> Self {
        Self {
            max_bytes: u64::from(max_mb) * 1024 * 1024,
            max_age_ms: u64::from(max_age_days.max(1)) * MS_PER_DAY,
            rotate_bytes: ROTATE_BYTES,
        }
    }
}

impl Default for SpoolLimits {
    fn default() -> Self {
        Self::new(256, 7)
    }
}

#[derive(Debug, Clone)]
struct Segment {
    path: PathBuf,
    first_seq: u64,
    last_seq: u64,
    bytes: u64,
    first_ts_ms: u64,
    last_ts_ms: u64,
}

#[derive(Debug)]
pub struct Spool {
    dir: PathBuf,
    limits: SpoolLimits,
    /// Oldest first; the last one is the segment being written when `writer` is open.
    segments: VecDeque<Segment>,
    writer: Option<File>,
    next_seq: u64,
    acked: u64,
    dirty: bool,
    dropped_updates: u64,
}

fn segment_name(first_seq: u64) -> String {
    format!("{first_seq:020}.jsonl")
}

fn parse_segment_name(name: &str) -> Option<u64> {
    let digits = name.strip_suffix(".jsonl")?;
    (digits.len() == 20 && digits.bytes().all(|b| b.is_ascii_digit()))
        .then(|| digits.parse().ok())
        .flatten()
}

/// Where a replay stopped: the segment (by its first seq) and the byte offset in it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReplayCursor {
    first_seq: u64,
    offset: u64,
}

fn parse_line(line: &str) -> Option<(u64, DaemonEnvelope)> {
    let env: DaemonEnvelope = serde_json::from_str(line).ok()?;
    Some((env.seq?, env))
}

impl Spool {
    /// Opens (creating) the spool directory, scanning the segments for the seq to continue from.
    pub fn open(dir: &Path, limits: SpoolLimits) -> io::Result<Self> {
        fs::create_dir_all(dir)?;
        let mut firsts: Vec<(u64, PathBuf)> = fs::read_dir(dir)?
            .filter_map(Result::ok)
            .filter_map(|e| {
                let name = e.file_name();
                parse_segment_name(name.to_str()?).map(|s| (s, e.path()))
            })
            .collect();
        firsts.sort_unstable_by_key(|(s, _)| *s);
        let count = firsts.len();
        let mut segments = VecDeque::new();
        for (i, (first, path)) in firsts.into_iter().enumerate() {
            if let Some(seg) = scan_segment(&path, first, i + 1 == count)? {
                segments.push_back(seg);
            } else {
                fs::remove_file(&path)?;
            }
        }
        let deleted_max = read_seq_file(dir);
        let max_seq = segments
            .iter()
            .map(|s| s.last_seq)
            .max()
            .unwrap_or(0)
            .max(deleted_max);
        Ok(Self {
            dir: dir.to_owned(),
            limits,
            segments,
            writer: None,
            next_seq: max_seq + 1,
            acked: deleted_max,
            dirty: false,
            dropped_updates: 0,
        })
    }

    pub fn set_limits(&mut self, limits: SpoolLimits) {
        self.limits = limits;
    }

    pub fn bytes(&self) -> u64 {
        self.segments.iter().map(|s| s.bytes).sum()
    }

    /// The last seq handed out (0 before the first).
    pub fn last_seq(&self) -> u64 {
        self.next_seq - 1
    }

    pub fn acked(&self) -> u64 {
        self.acked
    }

    pub fn dropped_updates(&self) -> u64 {
        self.dropped_updates
    }

    pub fn health(&self) -> SpoolHealth {
        SpoolHealth {
            bytes: self.bytes(),
            oldest_ms: self.segments.front().map(|s| s.first_ts_ms),
            dropped_updates: self.dropped_updates,
        }
    }

    /// Wraps a spooled body in an envelope with the next seq and appends it. Returns `None`
    /// when the body is a `track.update` and the spool is over its size cap. A write error is
    /// logged and the envelope is still returned (it can be sent live but not replayed).
    pub fn append(&mut self, body: DaemonMessage, now_ms: u64) -> Option<DaemonEnvelope> {
        debug_assert!(body.is_spooled());
        if matches!(body, DaemonMessage::TrackUpdate(_)) && self.bytes() >= self.limits.max_bytes {
            self.dropped_updates += 1;
            return None;
        }
        let env = DaemonEnvelope {
            seq: Some(self.next_seq),
            id: Uuid::now_v7(),
            ts_ms: now_ms,
            body,
        };
        self.next_seq += 1;
        if let Err(e) = self.write(&env) {
            tracing::error!(error = %e, seq = ?env.seq, "spool write failed");
        }
        Some(env)
    }

    fn write(&mut self, env: &DaemonEnvelope) -> io::Result<()> {
        let seq = env.seq.unwrap_or_default();
        let mut line = serde_json::to_vec(env).map_err(io::Error::other)?;
        line.push(b'\n');
        let len = line.len() as u64;
        let rotate = self
            .segments
            .back()
            .is_none_or(|s| s.bytes >= self.limits.rotate_bytes);
        if self.writer.is_none() || rotate {
            self.close_writer()?;
            let path = self.dir.join(segment_name(seq));
            let file = OpenOptions::new().create(true).append(true).open(&path)?;
            self.writer = Some(file);
            self.segments.push_back(Segment {
                path,
                first_seq: seq,
                last_seq: seq,
                bytes: 0,
                first_ts_ms: env.ts_ms,
                last_ts_ms: env.ts_ms,
            });
        }
        let (Some(file), Some(seg)) = (self.writer.as_mut(), self.segments.back_mut()) else {
            return Err(io::Error::other("spool segment missing"));
        };
        if let Err(e) = file.write_all(&line) {
            // Drop whatever part of the line reached the file, so the next append does not
            // start in the middle of a fragment. If that fails too, start a new segment.
            if file.set_len(seg.bytes).is_err() {
                self.writer = None;
            }
            return Err(e);
        }
        seg.last_seq = seq;
        seg.bytes += len;
        seg.last_ts_ms = env.ts_ms;
        self.dirty = true;
        Ok(())
    }

    fn close_writer(&mut self) -> io::Result<()> {
        if let Some(file) = self.writer.take()
            && self.dirty
        {
            file.sync_data()?;
            self.dirty = false;
        }
        Ok(())
    }

    /// `fsync`s the open segment if anything was written since the last sync.
    pub fn sync(&mut self) -> io::Result<()> {
        if let Some(file) = &self.writer
            && self.dirty
        {
            file.sync_data()?;
            self.dirty = false;
        }
        Ok(())
    }

    /// Node committed everything up to `up_to_seq`: deletes the segments that are fully acked.
    pub fn ack(&mut self, up_to_seq: u64) -> io::Result<()> {
        let up_to = up_to_seq.min(self.last_seq());
        if up_to <= self.acked {
            return Ok(());
        }
        self.acked = up_to;
        let mut deleted = None;
        while let Some(front) = self.segments.front()
            && front.last_seq <= up_to
        {
            if self.segments.len() == 1 {
                self.close_writer()?;
            }
            let seg = self.segments.pop_front().expect("front exists");
            remove_if_exists(&seg.path)?;
            deleted = Some(seg.last_seq);
        }
        if let Some(seq) = deleted {
            write_seq_file(&self.dir, seq)?;
        }
        Ok(())
    }

    /// Deletes segments whose newest message is older than the age cap (acked or not).
    pub fn prune_expired(&mut self, now_ms: u64) -> io::Result<usize> {
        let cutoff = now_ms.saturating_sub(self.limits.max_age_ms);
        let mut removed = 0;
        let mut deleted = None;
        while let Some(front) = self.segments.front()
            && front.last_ts_ms < cutoff
        {
            if self.segments.len() == 1 {
                self.close_writer()?;
            }
            let seg = self.segments.pop_front().expect("front exists");
            tracing::warn!(
                first_seq = seg.first_seq,
                last_seq = seg.last_seq,
                "spool segment past the age cap deleted unacked"
            );
            remove_if_exists(&seg.path)?;
            deleted = Some(seg.last_seq);
            removed += 1;
        }
        if let Some(seq) = deleted {
            self.acked = self.acked.max(seq);
            write_seq_file(&self.dir, seq)?;
        }
        Ok(removed)
    }

    /// The next batch (at most `batch` envelopes, oldest first) of the unacked replay after a
    /// connect, resuming at `cursor` (`None`: the start). Returns the batch and the cursor for
    /// the next call, `None` when the replay is complete. Only one batch is in memory at a
    /// time; the caller can send it before asking for the next.
    pub fn replay_batch(
        &self,
        cursor: Option<ReplayCursor>,
        batch: usize,
    ) -> io::Result<(Vec<DaemonEnvelope>, Option<ReplayCursor>)> {
        let batch = batch.max(1);
        let mut buf = Vec::with_capacity(batch.min(1024));
        let from = cursor.unwrap_or_default();
        for seg in &self.segments {
            if seg.last_seq <= self.acked || seg.first_seq < from.first_seq {
                continue;
            }
            let mut offset = if seg.first_seq == from.first_seq {
                from.offset
            } else {
                0
            };
            let file = match File::open(&seg.path) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let mut reader = BufReader::new(file);
            reader.seek(SeekFrom::Start(offset))?;
            let mut line = String::new();
            loop {
                if buf.len() >= batch {
                    return Ok((
                        buf,
                        Some(ReplayCursor {
                            first_seq: seg.first_seq,
                            offset,
                        }),
                    ));
                }
                line.clear();
                let n = reader.read_line(&mut line)?;
                // Stop at the end, or at an unterminated line (a write in progress).
                if n == 0 || !line.ends_with('\n') {
                    break;
                }
                offset += n as u64;
                let Some((seq, env)) = parse_line(line.trim_end()) else {
                    continue;
                };
                if seq > self.acked {
                    buf.push(env);
                }
            }
        }
        Ok((buf, None))
    }

    /// Every unacked envelope, oldest first, in batches of at most `batch`. `f` returning an
    /// error stops the replay.
    pub fn for_each_unacked<E>(
        &self,
        batch: usize,
        mut f: impl FnMut(Vec<DaemonEnvelope>) -> Result<(), E>,
    ) -> Result<(), E>
    where
        E: From<io::Error>,
    {
        let mut cursor = None;
        loop {
            let (buf, next) = self.replay_batch(cursor, batch)?;
            if !buf.is_empty() {
                f(buf)?;
            }
            match next {
                Some(c) => cursor = Some(c),
                None => return Ok(()),
            }
        }
    }

    /// Every unacked envelope (tests and small spools).
    pub fn unacked(&self) -> io::Result<Vec<DaemonEnvelope>> {
        let mut all = Vec::new();
        self.for_each_unacked(usize::MAX, |b| {
            all.extend(b);
            Ok::<(), io::Error>(())
        })?;
        Ok(all)
    }
}

impl Drop for Spool {
    fn drop(&mut self) {
        if let Err(e) = self.sync() {
            tracing::error!(error = %e, "spool sync on close failed");
        }
    }
}

fn remove_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn read_seq_file(dir: &Path) -> u64 {
    fs::read_to_string(dir.join(SEQ_FILE))
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}

fn write_seq_file(dir: &Path, seq: u64) -> io::Result<()> {
    if read_seq_file(dir) >= seq {
        return Ok(());
    }
    let tmp = dir.join(format!("{SEQ_FILE}.tmp"));
    {
        let mut f = File::create(&tmp)?;
        writeln!(f, "{seq}")?;
        f.sync_data()?;
    }
    fs::rename(tmp, dir.join(SEQ_FILE))
}

/// Reads one segment. In the last segment an unterminated (torn) final line is cut off; any
/// other unreadable line is skipped and the valid lines after it are kept. `None`: the segment holds nothing.
fn scan_segment(path: &Path, first: u64, last: bool) -> io::Result<Option<Segment>> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut seg = Segment {
        path: path.to_owned(),
        first_seq: first,
        last_seq: 0,
        bytes: 0,
        first_ts_ms: 0,
        last_ts_ms: 0,
    };
    let mut any = false;
    let mut good_end = 0u64;
    let mut offset = 0u64;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)? as u64;
        if n == 0 {
            break;
        }
        offset += n;
        let complete = line.ends_with('\n');
        match parse_line(line.trim_end()).filter(|_| complete) {
            Some((seq, env)) => {
                if !any {
                    seg.first_seq = seq;
                    seg.first_ts_ms = env.ts_ms;
                    any = true;
                }
                seg.last_seq = seg.last_seq.max(seq);
                seg.last_ts_ms = env.ts_ms;
                good_end = offset;
            }
            None if last && !complete => {
                tracing::warn!(path = %path.display(), "spool: cutting off a torn last line");
                break;
            }
            None => {
                tracing::warn!(path = %path.display(), "spool: skipping an unreadable line");
                good_end = offset;
            }
        }
    }
    if last && good_end < offset {
        OpenOptions::new()
            .write(true)
            .open(path)?
            .set_len(good_end)?;
    }
    seg.bytes = good_end;
    Ok(any.then_some(seg))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{CameraState, CameraStateChange, TrackUpdate};

    fn state(n: u64) -> DaemonMessage {
        DaemonMessage::CameraState(CameraStateChange {
            camera_id: format!("cam{n}"),
            state: CameraState::Analysing,
            reason: None,
            since_ms: n,
        })
    }

    fn update() -> DaemonMessage {
        DaemonMessage::TrackUpdate(TrackUpdate {
            track_id: Uuid::now_v7(),
            samples: vec![],
            zones: vec![],
            class: None,
        })
    }

    fn seqs(spool: &Spool) -> Vec<u64> {
        spool
            .unacked()
            .unwrap()
            .iter()
            .map(|e| e.seq.unwrap())
            .collect()
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| parse_segment_name(n).is_some())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn appends_replays_and_continues_seq_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        for n in 1..=3 {
            let env = spool.append(state(n), 1000 + n).unwrap();
            assert_eq!(env.seq, Some(n));
        }
        assert_eq!(seqs(&spool), vec![1, 2, 3]);
        drop(spool);
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        assert_eq!(seqs(&spool), vec![1, 2, 3]);
        assert_eq!(spool.append(state(4), 2000).unwrap().seq, Some(4));
        assert_eq!(spool.health().oldest_ms, Some(1001));
    }

    #[test]
    fn ack_deletes_whole_segments_and_seq_survives_an_empty_spool() {
        let dir = tempfile::tempdir().unwrap();
        let limits = SpoolLimits {
            rotate_bytes: 1,
            ..SpoolLimits::default()
        };
        let mut spool = Spool::open(dir.path(), limits).unwrap();
        for n in 1..=4 {
            spool.append(state(n), n).unwrap();
        }
        assert_eq!(
            files(dir.path()).len(),
            4,
            "one segment per message at rotate 1"
        );
        spool.ack(2).unwrap();
        assert_eq!(files(dir.path()).len(), 2);
        assert_eq!(seqs(&spool), vec![3, 4]);
        spool.ack(99).unwrap();
        assert_eq!(files(dir.path()), Vec::<String>::new());
        assert_eq!(spool.bytes(), 0);
        drop(spool);
        let mut spool = Spool::open(dir.path(), limits).unwrap();
        assert_eq!(seqs(&spool), Vec::<u64>::new());
        assert_eq!(spool.append(state(5), 5).unwrap().seq, Some(5));
    }

    #[test]
    fn partial_ack_inside_a_segment_hides_the_acked_lines_from_replay() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        for n in 1..=3 {
            spool.append(state(n), n).unwrap();
        }
        spool.ack(2).unwrap();
        assert_eq!(files(dir.path()).len(), 1);
        assert_eq!(seqs(&spool), vec![3]);
        spool.append(state(4), 4).unwrap();
        assert_eq!(seqs(&spool), vec![3, 4]);
    }

    #[test]
    fn a_torn_last_line_is_cut_off() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        spool.append(state(1), 1).unwrap();
        spool.append(state(2), 2).unwrap();
        drop(spool);
        let path = dir.path().join(segment_name(1));
        let mut f = OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"{\"seq\":3,\"id\":\"01").unwrap();
        drop(f);
        let len_before = fs::metadata(&path).unwrap().len();
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        assert!(fs::metadata(&path).unwrap().len() < len_before);
        assert_eq!(seqs(&spool), vec![1, 2]);
        assert_eq!(spool.append(state(3), 3).unwrap().seq, Some(3));
        drop(spool);
        let spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        assert_eq!(seqs(&spool), vec![1, 2, 3]);
    }

    #[test]
    fn a_fragment_in_the_middle_does_not_drop_later_lines() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        spool.append(state(1), 1).unwrap();
        drop(spool);
        let path = dir.path().join(segment_name(1));
        let mut f = OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"{\"seq\":2,\"id\":\"01\"}\n").unwrap();
        drop(f);
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        assert_eq!(spool.append(state(3), 3).unwrap().seq, Some(2));
        spool.append(state(4), 4).unwrap();
        drop(spool);
        let spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        assert_eq!(seqs(&spool), vec![1, 2, 3]);
    }

    #[test]
    fn replay_is_streamed_in_bounded_batches() {
        let dir = tempfile::tempdir().unwrap();
        let limits = SpoolLimits {
            rotate_bytes: 400,
            ..SpoolLimits::default()
        };
        let mut spool = Spool::open(dir.path(), limits).unwrap();
        for n in 1..=25 {
            spool.append(state(n), n).unwrap();
        }
        assert!(files(dir.path()).len() > 1, "spans several segments");
        spool.ack(5).unwrap();
        let mut cursor = None;
        let mut all = Vec::new();
        let mut batches = 0;
        loop {
            let (buf, next) = spool.replay_batch(cursor, 4).unwrap();
            assert!(buf.len() <= 4);
            batches += 1;
            all.extend(buf.iter().map(|e| e.seq.unwrap()));
            match next {
                Some(c) => cursor = Some(c),
                None => break,
            }
        }
        assert_eq!(all, (6..=25).collect::<Vec<_>>());
        assert!(batches >= 5);
    }

    #[test]
    fn over_the_size_cap_only_updates_are_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let limits = SpoolLimits {
            max_bytes: 1,
            ..SpoolLimits::default()
        };
        let mut spool = Spool::open(dir.path(), limits).unwrap();
        assert!(spool.append(update(), 1).is_some(), "under the cap");
        assert!(spool.append(update(), 2).is_none());
        assert!(spool.append(state(3), 3).is_some());
        assert_eq!(spool.dropped_updates(), 1);
        assert_eq!(spool.health().dropped_updates, 1);
        assert_eq!(seqs(&spool), vec![1, 2]);
    }

    #[test]
    fn segments_past_the_age_cap_are_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let limits = SpoolLimits {
            rotate_bytes: 1,
            ..SpoolLimits::new(256, 1)
        };
        let mut spool = Spool::open(dir.path(), limits).unwrap();
        spool.append(state(1), 1_000).unwrap();
        spool.append(state(2), MS_PER_DAY + 5_000).unwrap();
        assert_eq!(spool.prune_expired(MS_PER_DAY + 2_000).unwrap(), 1);
        assert_eq!(seqs(&spool), vec![2]);
        assert_eq!(spool.prune_expired(3 * MS_PER_DAY).unwrap(), 1);
        assert_eq!(seqs(&spool), Vec::<u64>::new());
        assert_eq!(spool.append(state(3), 3 * MS_PER_DAY).unwrap().seq, Some(3));
    }

    #[test]
    fn ignores_foreign_files_and_ack_beyond_the_last_seq() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("notes.txt"), "x").unwrap();
        let mut spool = Spool::open(dir.path(), SpoolLimits::default()).unwrap();
        spool.append(state(1), 1).unwrap();
        spool.ack(50).unwrap();
        assert_eq!(spool.acked(), 1);
        assert_eq!(spool.append(state(2), 2).unwrap().seq, Some(2));
        assert!(dir.path().join("notes.txt").exists());
    }

    #[test]
    fn segment_names_round_trip() {
        assert_eq!(parse_segment_name(&segment_name(42)), Some(42));
        assert_eq!(parse_segment_name("42.jsonl"), None);
        assert_eq!(parse_segment_name("0000000000000000004x.jsonl"), None);
    }
}
