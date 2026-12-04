//! Track events: started, sample, zone enter and exit, ended.
//!
//! Also the sample downsampling (the best-score detection of each second while moving,
//! one every 10 s while stationary) and the statistics a track reports when it ends.

use uuid::Uuid;

use super::Source;
use super::geometry::BBox;

/// Why a track ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EndReason {
    /// Not seen for longer than the lost timeout (3 s moving, 60 s stationary).
    Lost,
    /// The PTZ head started moving.
    PtzMove,
    /// Analytics paused for the camera (talk-back).
    Paused,
    /// The camera's stream was lost.
    StreamLost,
    /// The track reached the maximum duration and continues under a new id.
    MaxDuration,
    /// The daemon is shutting down.
    Shutdown,
    /// Analytics disabled for the camera.
    Disabled,
}

impl EndReason {
    /// The protocol's `track.end` reason.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Lost => "lost",
            Self::PtzMove => "ptz_move",
            Self::Paused => "paused",
            Self::StreamLost => "stream_lost",
            Self::MaxDuration => "max_duration",
            Self::Shutdown => "shutdown",
            Self::Disabled => "disabled",
        }
    }
}

/// One observation of a track: the detected box (not the Kalman estimate) and score.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    /// Frame time, UTC ms.
    pub ts_ms: i64,
    /// Detected box.
    pub bbox: BBox,
    /// Detection score.
    pub score: f64,
    /// Whether the track was stationary at that time.
    pub stationary: bool,
    /// Smoothed speed in body lengths per second (0 for the first observation of a track).
    pub speed: f64,
}

/// Summary of a track, sent when it ends.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrackStats {
    /// Highest detection score.
    pub max_score: f64,
    /// Median detection score over every detection (0.01 resolution).
    pub median_score: f64,
    /// Samples sent: the first one plus every `Sample` event.
    pub samples: u32,
    /// Frames the track was detected in.
    pub hits: u32,
    /// The same detections by source (they add up to `hits`).
    pub hits_by_source: SourceHits,
    /// Time spent stationary between the first and the last detection.
    pub stationary_ms: i64,
    /// Time spent moving between the first and the last detection.
    pub moving_ms: i64,
    /// Highest smoothed speed of any detection, in body lengths per second.
    pub max_speed: f64,
}

/// Detections of a track per source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SourceHits {
    /// Substream frames.
    pub sub: u32,
    /// Main-stream tile passes.
    pub tile: u32,
    /// Main-stream crops.
    pub crop: u32,
}

impl SourceHits {
    fn add(&mut self, source: Source) {
        let count = match source {
            Source::Sub => &mut self.sub,
            Source::Tile => &mut self.tile,
            Source::Crop => &mut self.crop,
        };
        *count = count.saturating_add(1);
    }
}

/// What the tracker reports. A track's events always come in order: `Started`, then
/// samples and zone events, then `Ended`. Tentative tracks report nothing.
#[derive(Debug, Clone, PartialEq)]
pub enum TrackEvent<C> {
    /// A track was confirmed. It began at `start_ms`, its first detection.
    Started {
        track_id: Uuid,
        class: C,
        start_ms: i64,
        preset_id: Option<i64>,
        pose_epoch: u64,
        first: Sample,
    },
    /// A downsampled observation.
    Sample { track_id: Uuid, sample: Sample },
    /// The track entered an include zone at `ts_ms`.
    ZoneEnter {
        track_id: Uuid,
        zone_id: i64,
        ts_ms: i64,
    },
    /// The track left an include zone at `ts_ms` (also sent for every zone it is in when it ends).
    ZoneExit {
        track_id: Uuid,
        zone_id: i64,
        ts_ms: i64,
    },
    /// A confirmed track's class changed: a later class's vote overtook the one `Started` (or
    /// the previous `ClassChanged`) reported. Only tracks of an association group change.
    ClassChanged { track_id: Uuid, class: C },
    /// The track ended; `end_ms` is when it was last seen. `class` is its final class,
    /// which may differ from the one `Started` reported (see [`super::CameraTracker`]'s
    /// association groups).
    Ended {
        track_id: Uuid,
        class: C,
        end_ms: i64,
        reason: EndReason,
        stats: TrackStats,
        /// The best-score detection, for the thumbnail.
        best: Sample,
    },
}

impl<C> TrackEvent<C> {
    /// The track the event belongs to.
    pub fn track_id(&self) -> Uuid {
        match self {
            Self::Started { track_id, .. }
            | Self::Sample { track_id, .. }
            | Self::ZoneEnter { track_id, .. }
            | Self::ZoneExit { track_id, .. }
            | Self::ClassChanged { track_id, .. }
            | Self::Ended { track_id, .. } => *track_id,
        }
    }
}

/// Sample downsampling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SampleConfig {
    /// One sample per this many ms while the track moves.
    pub moving_interval_ms: i64,
    /// One sample per this many ms while the track is stationary.
    pub stationary_interval_ms: i64,
}

impl Default for SampleConfig {
    fn default() -> Self {
        Self {
            moving_interval_ms: 1_000,
            stationary_interval_ms: 10_000,
        }
    }
}

impl SampleConfig {
    const fn interval_ms(&self, stationary: bool) -> i64 {
        if stationary {
            self.stationary_interval_ms
        } else {
            self.moving_interval_ms
        }
    }
}

/// Keeps the best-score detection of the current window (starting on a whole second, one
/// interval long) and hands it out when a detection arrives after the window.
#[derive(Debug, Clone)]
pub(crate) struct Sampler {
    window_start_ms: i64,
    pending: Option<Sample>,
}

impl Sampler {
    /// After the first sample, which `Started` carries: its window is used up.
    pub(crate) fn new(first: &Sample) -> Self {
        Self {
            window_start_ms: whole_second(first.ts_ms),
            pending: None,
        }
    }

    /// Offer one detection; returns the previous window's best when this one opens a new window.
    pub(crate) fn offer(&mut self, sample: Sample, config: &SampleConfig) -> Option<Sample> {
        let window_end = self.window_start_ms + config.interval_ms(sample.stationary);
        if sample.ts_ms < window_end {
            if let Some(pending) = &mut self.pending
                && sample.score > pending.score
            {
                *pending = sample;
            }
            return None;
        }
        self.window_start_ms = whole_second(sample.ts_ms);
        self.pending.replace(sample)
    }

    /// The best of the unfinished window, when the track ends.
    pub(crate) fn flush(&mut self) -> Option<Sample> {
        self.pending.take()
    }
}

fn whole_second(ts_ms: i64) -> i64 {
    ts_ms - ts_ms.rem_euclid(1_000)
}

/// Score histogram bins: 0.00, 0.01, ..., 1.00.
const SCORE_BINS: usize = 101;

/// Running statistics of one track.
#[derive(Debug, Clone)]
pub(crate) struct StatsAcc {
    histogram: [u32; SCORE_BINS],
    hits: u32,
    by_source: SourceHits,
    samples: u32,
    best: Sample,
    stationary_ms: i64,
    moving_ms: i64,
    max_speed: f64,
}

impl StatsAcc {
    /// Statistics of a track whose first detection (and first sample) is `first`, from `source`.
    pub(crate) fn new(first: Sample, source: Source) -> Self {
        let mut histogram = [0; SCORE_BINS];
        histogram[score_bin(first.score)] = 1;
        let mut by_source = SourceHits::default();
        by_source.add(source);
        Self {
            histogram,
            hits: 1,
            by_source,
            samples: 1,
            best: first,
            stationary_ms: 0,
            moving_ms: 0,
            max_speed: first.speed,
        }
    }

    /// One more detection from `source`, `elapsed_ms` after the previous one, during which
    /// the track was stationary or not.
    pub(crate) fn add(
        &mut self,
        sample: Sample,
        source: Source,
        elapsed_ms: i64,
        was_stationary: bool,
    ) {
        self.hits = self.hits.saturating_add(1);
        self.by_source.add(source);
        let bin = &mut self.histogram[score_bin(sample.score)];
        *bin = bin.saturating_add(1);
        if sample.score > self.best.score {
            self.best = sample;
        }
        if sample.speed.is_finite() {
            self.max_speed = self.max_speed.max(sample.speed);
        }
        let elapsed = elapsed_ms.max(0);
        if was_stationary {
            self.stationary_ms += elapsed;
        } else {
            self.moving_ms += elapsed;
        }
    }

    /// One more sample sent.
    pub(crate) fn sampled(&mut self) {
        self.samples = self.samples.saturating_add(1);
    }

    pub(crate) const fn hits(&self) -> u32 {
        self.hits
    }

    pub(crate) const fn best(&self) -> Sample {
        self.best
    }

    pub(crate) fn finish(&self) -> TrackStats {
        TrackStats {
            max_score: self.best.score,
            median_score: self.median(),
            samples: self.samples,
            hits: self.hits,
            hits_by_source: self.by_source,
            stationary_ms: self.stationary_ms,
            moving_ms: self.moving_ms,
            max_speed: self.max_speed,
        }
    }

    fn median(&self) -> f64 {
        let value_at = |rank: u32| {
            let mut seen = 0_u32;
            for (bin, &count) in self.histogram.iter().enumerate() {
                seen = seen.saturating_add(count);
                if seen > rank {
                    return bin as f64 / 100.0;
                }
            }
            1.0
        };
        let hits = self.hits.max(1);
        f64::midpoint(value_at((hits - 1) / 2), value_at(hits / 2))
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to 0..=100
fn score_bin(score: f64) -> usize {
    if score.is_nan() {
        return 0;
    }
    (score.clamp(0.0, 1.0) * 100.0).round() as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(ts_ms: i64, score: f64, stationary: bool) -> Sample {
        Sample {
            ts_ms,
            bbox: BBox::new(0.1, 0.1, 0.1, 0.1),
            score,
            stationary,
            speed: 0.0,
        }
    }

    #[test]
    fn end_reasons_use_the_protocol_names() {
        let names: Vec<&str> = [
            EndReason::Lost,
            EndReason::PtzMove,
            EndReason::Paused,
            EndReason::StreamLost,
            EndReason::MaxDuration,
            EndReason::Shutdown,
            EndReason::Disabled,
        ]
        .into_iter()
        .map(EndReason::as_str)
        .collect();
        assert_eq!(
            names,
            [
                "lost",
                "ptz_move",
                "paused",
                "stream_lost",
                "max_duration",
                "shutdown",
                "disabled"
            ]
        );
    }

    #[test]
    fn moving_tracks_get_the_best_detection_of_each_second() {
        let config = SampleConfig::default();
        let first = sample(10_100, 0.8, false);
        let mut sampler = Sampler::new(&first);
        let mut out = Vec::new();
        // 10 fps from 10.2 s to 13.5 s; the score peaks at x.5 s in every second.
        for i in 1..=34 {
            let ts = 10_100 + i * 100;
            let score = if ts % 1_000 == 500 { 0.95 } else { 0.7 };
            out.extend(sampler.offer(sample(ts, score, false), &config));
        }
        // The first second belongs to `first`; 11 s and 12 s are complete; 13 s is pending.
        let times: Vec<i64> = out.iter().map(|s| s.ts_ms).collect();
        assert_eq!(times, vec![11_500, 12_500]);
        assert_eq!(sampler.flush().map(|s| s.ts_ms), Some(13_500));
        assert!(sampler.flush().is_none());
    }

    #[test]
    fn stationary_tracks_are_sampled_every_10_s() {
        let config = SampleConfig::default();
        let mut sampler = Sampler::new(&sample(0, 0.8, false));
        let mut out = Vec::new();
        for i in 1..=60 {
            out.extend(sampler.offer(sample(i * 500, 0.8, true), &config));
        }
        let times: Vec<i64> = out.iter().map(|s| s.ts_ms).collect();
        assert_eq!(times, vec![10_000, 20_000]);
        // Moving again: the 10 s window that opened at 30 s closes after one second.
        for ts in [30_600, 31_000, 32_000] {
            out.extend(sampler.offer(sample(ts, 0.8, false), &config));
        }
        let times: Vec<i64> = out.iter().map(|s| s.ts_ms).collect();
        assert_eq!(times, vec![10_000, 20_000, 30_000, 31_000]);
    }

    #[test]
    fn stats_track_median_best_and_time_split() {
        let mut stats = StatsAcc::new(sample(0, 0.5, false), Source::Sub);
        stats.add(sample(1_000, 0.9, false), Source::Tile, 1_000, false);
        stats.add(sample(3_000, 0.7, true), Source::Crop, 2_000, false);
        stats.add(sample(13_000, 0.6, true), Source::Crop, 10_000, true);
        stats.sampled();
        let s = stats.finish();
        assert_eq!((s.hits, s.samples), (4, 2));
        assert_eq!(
            s.hits_by_source,
            SourceHits {
                sub: 1,
                tile: 1,
                crop: 2
            }
        );
        assert!((s.max_score - 0.9).abs() < 1e-12);
        assert_eq!(stats.best().ts_ms, 1_000);
        // Scores 0.5, 0.6, 0.7, 0.9: median 0.65.
        assert!((s.median_score - 0.65).abs() < 1e-9, "{}", s.median_score);
        assert_eq!((s.moving_ms, s.stationary_ms), (3_000, 10_000));
        assert_eq!(stats.hits(), 4);
    }
}
