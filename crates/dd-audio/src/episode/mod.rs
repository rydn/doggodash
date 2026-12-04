//! Bark episodes: the per-camera state machine over window scores ([`builder`]) and the
//! summary of a finished episode ([`summary`], 1:1 with the protocol's `BarkEnd`).

pub mod builder;
pub mod summary;

pub use builder::{
    EpisodeBuilder, EpisodeEvent, EpisodeParams, GAP_MS, KindThresholds, WindowResult,
};
pub use summary::{
    CENTRE_OFFSET_MS, EndReason, EpisodeSummary, HALF_HOP_MS, HOP_MS, MAX_SCORES, WindowScores,
};
