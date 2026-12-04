//! Per-camera tracking: Kalman filter, Hungarian assignment, `ByteTrack` association,
//! track lifecycle (incl. stationary), filters, zones and track events.
//!
//! The entry point is [`CameraTracker`], one per camera, fed the detections of every
//! processed frame. It is pure (no I/O, no clock: every timestamp comes from the caller)
//! and generic over the detector's class type `C`, so it does not depend on the detector
//! module.
//!
//! The association follows `ByteTrack` (<https://github.com/ifzhang/ByteTrack>, MIT
//! License, Copyright (c) 2021 Yifu Zhang); see `bytetrack.rs` and `kalman.rs`.

pub mod assign;
pub mod bytetrack;
pub mod camera;
pub mod events;
pub mod filters;
pub mod geometry;
pub mod kalman;
pub mod lifecycle;
pub mod zones;

pub use bytetrack::AssocConfig;
pub use camera::{CameraTracker, Pose, TrackView, TrackerConfig};
pub use events::{EndReason, Sample, SampleConfig, TrackEvent, TrackStats};
pub use filters::{ClassFilter, FilterSettings};
pub use geometry::{BBox, Point};
pub use kalman::KalmanConfig;
pub use lifecycle::{LifecycleConfig, TrackState};
pub use zones::{Zone, ZoneKind};

/// One detection of one frame, as the tracker takes it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Observation<C> {
    /// Detector class (the tracker only matches detections to tracks of the same class).
    pub class: C,
    /// Box in normalised frame coordinates.
    pub bbox: BBox,
    /// Detector score, 0..1. Pass every detection down to the detector's floor (0.25): the
    /// ones under the high score still keep confirmed tracks alive (second pass).
    pub score: f64,
}
