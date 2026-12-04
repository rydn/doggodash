//! The summary of a finished episode (1:1 with the protocol's `BarkEnd`).

use serde::Serialize;
use uuid::Uuid;

use crate::dsp::ENERGY_FLOOR_DB;
use crate::model::{Kind, KindScores};

/// Window hop in ms (48 frames of 10 ms).
pub const HOP_MS: u32 = 480;
/// A window's centre is its `start_ms` + this (the midpoint of its 975 ms extent).
pub const CENTRE_OFFSET_MS: i64 = 487;
/// Each window "owns" `[centre - 240, centre + 240)`.
pub const HALF_HOP_MS: i64 = 240;
/// At most this many score values per kind in a summary; longer episodes are max-pooled.
pub const MAX_SCORES: usize = 1200;
/// The clip is the peak ± this…
pub const CLIP_HALF_MS: i64 = 4000;
/// …clamped to the episode ± this.
pub const CLIP_PAD_MS: i64 = 2000;

/// Why an episode ended.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    Quiet,
    MaxDuration,
    Paused,
    StreamLost,
    Disabled,
    Shutdown,
}

/// Per-window scores of an episode as bytes (`round(score * 255)`). Value `i` covers
/// `[first_ms + i·hop_ms, first_ms + (i+1)·hop_ms)`; missing windows (a stream gap) are 0.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowScores {
    pub hop_ms: u32,
    pub first_ms: i64,
    pub bark: Vec<u8>,
    pub howl: Vec<u8>,
    pub whine: Vec<u8>,
    pub growl: Vec<u8>,
}

/// A finished episode.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeSummary {
    pub id: Uuid,
    pub camera_id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub kind: Kind,
    pub end_reason: EndReason,
    pub continuation_of: Option<Uuid>,
    /// Onsets inside the owned hops of the positive windows.
    pub bark_count: u32,
    /// Windows from the first to the last positive one (both included).
    pub windows: u32,
    pub positive_windows: u32,
    /// Highest score of the episode kind, and the centre of its window.
    pub peak_score: f32,
    pub peak_ms: i64,
    /// Mean episode-kind score over the positive windows.
    pub mean_score: f32,
    /// Mean of the top 3 positive episode-kind scores.
    pub confidence: f32,
    /// Per-kind maxima over the episode's windows.
    pub peaks: KindScores,
    /// Loudest frame of the episode, dBFS.
    pub peak_dbfs: f32,
    pub clip_start_ms: i64,
    pub clip_end_ms: i64,
    pub scores: WindowScores,
}

/// One window as the builder keeps it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct WindowRecord {
    pub centre_ms: i64,
    pub scores: KindScores,
    pub positive: bool,
    pub onsets: u32,
    pub peak_db: f32,
}

/// The kind with the highest summed score over the positive windows, among `kinds` (all kinds
/// when empty). Ties go to the earlier kind in [`Kind::ALL`] order.
pub(crate) fn dominant_kind(records: &[WindowRecord], kinds: &[Kind]) -> Kind {
    let candidates: &[Kind] = if kinds.is_empty() { &Kind::ALL } else { kinds };
    let mut best = (Kind::Bark, f32::NEG_INFINITY);
    for kind in Kind::ALL.into_iter().filter(|k| candidates.contains(k)) {
        let sum: f32 = records
            .iter()
            .filter(|r| r.positive)
            .map(|r| r.scores.get(kind))
            .sum();
        if sum > best.1 {
            best = (kind, sum);
        }
    }
    best.0
}

/// Everything the summary needs besides the windows.
pub(crate) struct EpisodeMeta<'a> {
    pub id: Uuid,
    pub camera_id: &'a str,
    pub continuation_of: Option<Uuid>,
    pub kinds: &'a [Kind],
    pub end_reason: EndReason,
}

/// Builds the summary. `records` runs from the first positive window; trailing negative
/// windows (after the last positive) are ignored. Returns `None` without a positive window.
pub(crate) fn summarise(
    meta: &EpisodeMeta<'_>,
    records: &[WindowRecord],
) -> Option<EpisodeSummary> {
    let first = records.iter().position(|r| r.positive)?;
    let last = records.iter().rposition(|r| r.positive)?;
    let records = &records[first..=last];
    let kind = dominant_kind(records, meta.kinds);
    let start_ms = records[0].centre_ms - HALF_HOP_MS;
    let end_ms = records[records.len() - 1].centre_ms + HALF_HOP_MS;

    let mut peak = (f32::NEG_INFINITY, records[0].centre_ms);
    let mut peaks = KindScores::default();
    let mut peak_dbfs = ENERGY_FLOOR_DB;
    let mut positive_scores = Vec::new();
    let mut bark_count = 0u32;
    for r in records {
        let s = r.scores.get(kind);
        if s > peak.0 {
            peak = (s, r.centre_ms);
        }
        peaks = peaks.max(r.scores);
        peak_dbfs = peak_dbfs.max(r.peak_db);
        if r.positive {
            positive_scores.push(s);
            bark_count = bark_count.saturating_add(r.onsets);
        }
    }
    let positive_windows = u32::try_from(positive_scores.len()).unwrap_or(u32::MAX);
    let mean_score = positive_scores.iter().sum::<f32>() / positive_scores.len() as f32;
    positive_scores.sort_unstable_by(|a, b| b.total_cmp(a));
    let top = &positive_scores[..positive_scores.len().min(3)];
    let confidence = top.iter().sum::<f32>() / top.len() as f32;
    let (peak_score, peak_ms) = peak;

    Some(EpisodeSummary {
        id: meta.id,
        camera_id: meta.camera_id.to_owned(),
        start_ms,
        end_ms,
        kind,
        end_reason: meta.end_reason,
        continuation_of: meta.continuation_of,
        bark_count,
        windows: u32::try_from(records.len()).unwrap_or(u32::MAX),
        positive_windows,
        peak_score,
        peak_ms,
        mean_score,
        confidence,
        peaks,
        peak_dbfs,
        clip_start_ms: (peak_ms - CLIP_HALF_MS).max(start_ms - CLIP_PAD_MS),
        clip_end_ms: (peak_ms + CLIP_HALF_MS).min(end_ms + CLIP_PAD_MS),
        scores: window_scores(records),
    })
}

fn to_byte(score: f32) -> u8 {
    // Clamped to 0..=255 first, so the cast cannot truncate.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let b = (score.clamp(0.0, 1.0) * 255.0).round() as u8;
    b
}

/// Score bytes per kind on a regular 480 ms grid starting at the first window's owned hop,
/// max-pooled in pairs (doubling `hop_ms`) until each kind has at most [`MAX_SCORES`] values.
fn window_scores(records: &[WindowRecord]) -> WindowScores {
    let first_centre = records[0].centre_ms;
    let hop = i64::from(HOP_MS);
    let slot = |r: &WindowRecord| {
        usize::try_from((r.centre_ms - first_centre + hop / 2).div_euclid(hop)).unwrap_or(0)
    };
    let len = records.last().map_or(0, |r| slot(r) + 1);
    let mut grids: [Vec<u8>; 4] = std::array::from_fn(|_| vec![0; len]);
    for r in records {
        let i = slot(r);
        for (grid, kind) in grids.iter_mut().zip(Kind::ALL) {
            grid[i] = grid[i].max(to_byte(r.scores.get(kind)));
        }
    }
    let mut hop_ms = HOP_MS;
    while grids[0].len() > MAX_SCORES {
        for grid in &mut grids {
            *grid = grid
                .chunks(2)
                .map(|pair| pair.iter().copied().max().unwrap_or(0))
                .collect();
        }
        hop_ms *= 2;
    }
    let [bark, howl, whine, growl] = grids;
    WindowScores {
        hop_ms,
        first_ms: first_centre - HALF_HOP_MS,
        bark,
        howl,
        whine,
        growl,
    }
}
