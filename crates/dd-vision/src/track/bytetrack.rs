//! `ByteTrack` association (high and low score passes), same class only.
//!
//! Follows `yolox/tracker/byte_tracker.py` of `ByteTrack`
//! (<https://github.com/ifzhang/ByteTrack>, MIT License, Copyright (c) 2021 Yifu Zhang),
//! written fresh in Rust. Per frame:
//! 1. high-score detections against tracked and lost tracks, by `IoU` with the Kalman
//!    prediction fused with the score;
//! 2. low-score detections against the tracked tracks still unmatched, by `IoU`;
//! 3. (added here) stationary lost tracks, i.e. resting dogs that stopped being
//!    re-detected, against every detection still unmatched, by `IoU` with the box they
//!    were last seen in; before tentative tracks, so the old track wins;
//! 4. tentative tracks against the high-score detections still unmatched;
//! 5. the high-score detections still unmatched may start tentative tracks.
//!
//! Detections and tracks of different classes never match (the camera tracker passes an
//! association key as the class, so the classes of one group share a key). `ByteTrack`'s duplicate removal
//! (dropping the younger of a tracked and a lost track overlapping by `IoU` > 0.85) is left
//! out: a detection overlapping a lost track that much already goes to that track in pass 1
//! or 3, before any new track can start from it, unless another track of the class took it.

use super::Observation;
use super::assign::{CostMatrix, linear_assignment};
use super::geometry::BBox;

/// Association thresholds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AssocConfig {
    /// Detections at or above this score take the first pass and may start tracks
    /// (`ByteTrack` `track_thresh`).
    pub high_score: f64,
    /// Detections from this score up to `high_score` only take the second pass.
    pub low_score: f64,
    /// First pass: matched only at a cost (1 - `IoU` x score) up to this (`match_thresh`).
    pub high_cost_limit: f64,
    /// Second pass: matched only at a cost (1 - `IoU`) up to this.
    pub low_cost_limit: f64,
    /// Tentative tracks: matched only at a cost (1 - `IoU` x score) up to this.
    pub tentative_cost_limit: f64,
    /// A stationary lost track takes a detection overlapping its last box by this `IoU`.
    pub reacquire_iou: f64,
}

impl Default for AssocConfig {
    fn default() -> Self {
        Self {
            high_score: 0.5,
            low_score: 0.25,
            high_cost_limit: 0.8,
            low_cost_limit: 0.5,
            tentative_cost_limit: 0.7,
            reacquire_iou: 0.3,
        }
    }
}

/// How a track takes part in association.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Role {
    /// Confirmed and seen in the previous frame.
    Tracked,
    /// Confirmed, not seen lately, moving: matched by its prediction.
    LostMoving,
    /// Confirmed, not seen lately, stationary: matched by where it was last seen.
    LostStationary,
    /// Not confirmed yet.
    Tentative,
}

/// What association needs to know about one track.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Candidate<C> {
    pub(crate) class: C,
    pub(crate) role: Role,
    /// Kalman prediction for this frame.
    pub(crate) predicted: BBox,
    /// The box it was last detected in.
    pub(crate) last_seen: BBox,
}

/// One frame's association, as indices into the tracks and detections given.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Associations {
    /// (track, detection) pairs.
    pub(crate) matches: Vec<(usize, usize)>,
    /// Tracks without a detection.
    pub(crate) unmatched_tracks: Vec<usize>,
    /// High-score detections without a track: candidates for new tracks.
    pub(crate) new_tracks: Vec<usize>,
}

/// One Hungarian pass: matched pairs and what is left of both sides.
struct Pass {
    matches: Vec<(usize, usize)>,
    tracks_left: Vec<usize>,
    dets_left: Vec<usize>,
}

/// Associate one frame's detections with the tracks.
pub(crate) fn associate<C: Copy + Eq>(
    config: &AssocConfig,
    tracks: &[Candidate<C>],
    dets: &[Observation<C>],
) -> Associations {
    let dets_where = |keep: &dyn Fn(f64) -> bool| -> Vec<usize> {
        (0..dets.len()).filter(|&d| keep(dets[d].score)).collect()
    };
    let tracks_in = |roles: &[Role]| -> Vec<usize> {
        (0..tracks.len())
            .filter(|&t| roles.contains(&tracks[t].role))
            .collect()
    };
    let high = dets_where(&|s| s >= config.high_score);
    let low = dets_where(&|s| (config.low_score..config.high_score).contains(&s));

    let first = pass(
        tracks,
        &tracks_in(&[Role::Tracked, Role::LostMoving]),
        dets,
        &high,
        config.high_cost_limit,
        fused_cost,
    );
    let still_tracked: Vec<usize> = first
        .tracks_left
        .iter()
        .copied()
        .filter(|&t| tracks[t].role == Role::Tracked)
        .collect();
    let second = pass(
        tracks,
        &still_tracked,
        dets,
        &low,
        config.low_cost_limit,
        iou_cost,
    );
    let mut left: Vec<usize> = first
        .dets_left
        .iter()
        .chain(&second.dets_left)
        .copied()
        .collect();
    left.sort_unstable();
    let third = pass(
        tracks,
        &tracks_in(&[Role::LostStationary]),
        dets,
        &left,
        1.0 - config.reacquire_iou,
        last_seen_cost,
    );
    let high_left: Vec<usize> = third
        .dets_left
        .iter()
        .copied()
        .filter(|&d| dets[d].score >= config.high_score)
        .collect();
    let fourth = pass(
        tracks,
        &tracks_in(&[Role::Tentative]),
        dets,
        &high_left,
        config.tentative_cost_limit,
        fused_cost,
    );

    let mut matches = first.matches;
    matches.extend(second.matches);
    matches.extend(third.matches);
    matches.extend(fourth.matches);
    let mut taken = vec![false; tracks.len()];
    for &(t, _) in &matches {
        taken[t] = true;
    }
    Associations {
        matches,
        unmatched_tracks: (0..tracks.len()).filter(|&t| !taken[t]).collect(),
        new_tracks: fourth.dets_left,
    }
}

/// Match `pool` tracks against `candidates` detections; pairs of different classes never match.
fn pass<C: Copy + Eq>(
    tracks: &[Candidate<C>],
    pool: &[usize],
    dets: &[Observation<C>],
    candidates: &[usize],
    limit: f64,
    cost: fn(&Candidate<C>, &Observation<C>) -> f64,
) -> Pass {
    let matrix = CostMatrix::from_fn(pool.len(), candidates.len(), |r, c| {
        let (track, det) = (&tracks[pool[r]], &dets[candidates[c]]);
        if track.class == det.class {
            cost(track, det)
        } else {
            f64::INFINITY
        }
    });
    let assignment = linear_assignment(&matrix, limit);
    Pass {
        matches: assignment
            .matches
            .iter()
            .map(|&(r, c)| (pool[r], candidates[c]))
            .collect(),
        tracks_left: assignment.unmatched_rows.iter().map(|&r| pool[r]).collect(),
        dets_left: assignment
            .unmatched_cols
            .iter()
            .map(|&c| candidates[c])
            .collect(),
    }
}

/// `ByteTrack`'s `fuse_score`: 1 - `IoU` with the prediction x detection score.
fn fused_cost<C>(track: &Candidate<C>, det: &Observation<C>) -> f64 {
    1.0 - track.predicted.iou(det.bbox) * det.score
}

fn iou_cost<C>(track: &Candidate<C>, det: &Observation<C>) -> f64 {
    1.0 - track.predicted.iou(det.bbox)
}

fn last_seen_cost<C>(track: &Candidate<C>, det: &Observation<C>) -> f64 {
    1.0 - track.last_seen.iou(det.bbox)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(role: Role, predicted: BBox, last_seen: BBox) -> Candidate<char> {
        Candidate {
            class: 'd',
            role,
            predicted,
            last_seen,
        }
    }

    fn det(class: char, bbox: BBox, score: f64) -> Observation<char> {
        Observation { class, bbox, score }
    }

    const A: BBox = BBox::new(0.1, 0.1, 0.2, 0.2);
    const B: BBox = BBox::new(0.6, 0.6, 0.2, 0.2);
    /// Overlaps A by `IoU` 0.6: 0.2 x 0.15 / (0.08 - 0.03).
    const A_SHIFTED: BBox = BBox::new(0.1, 0.15, 0.2, 0.2);

    #[test]
    fn high_scores_match_by_prediction_and_leftovers_start_tracks() {
        let tracks = [track(Role::Tracked, A, A), track(Role::LostMoving, B, B)];
        let dets = [
            det('d', B, 0.9),
            det('d', A, 0.8),
            det('d', BBox::new(0.4, 0.0, 0.1, 0.1), 0.9),
        ];
        let a = associate(&AssocConfig::default(), &tracks, &dets);
        assert_eq!(a.matches, vec![(0, 1), (1, 0)]);
        assert_eq!(a.unmatched_tracks, Vec::<usize>::new());
        assert_eq!(a.new_tracks, vec![2]);
    }

    #[test]
    fn classes_never_mix() {
        let tracks = [track(Role::Tracked, A, A)];
        let a = associate(&AssocConfig::default(), &tracks, &[det('c', A, 0.9)]);
        assert_eq!(a.matches, []);
        assert_eq!((a.unmatched_tracks, a.new_tracks), (vec![0], vec![0]));
    }

    #[test]
    fn low_scores_only_keep_tracked_tracks_and_never_start_one() {
        let tracks = [track(Role::Tracked, A, A), track(Role::LostMoving, B, B)];
        let dets = [
            det('d', A, 0.3),
            det('d', B, 0.3),
            det('d', BBox::new(0.4, 0.0, 0.1, 0.1), 0.4),
        ];
        let a = associate(&AssocConfig::default(), &tracks, &dets);
        assert_eq!(a.matches, vec![(0, 0)]);
        assert_eq!(a.unmatched_tracks, vec![1]);
        assert_eq!(a.new_tracks, Vec::<usize>::new());
        // Under the low floor nothing matches.
        let a = associate(&AssocConfig::default(), &tracks[..1], &[det('d', A, 0.2)]);
        assert_eq!(a.matches, []);
    }

    #[test]
    fn stationary_lost_tracks_reacquire_by_their_last_box() {
        // The prediction drifted away; the last box still overlaps by IoU 0.6.
        let tracks = [track(Role::LostStationary, B, A)];
        for score in [0.9, 0.3] {
            let a = associate(
                &AssocConfig::default(),
                &tracks,
                &[det('d', A_SHIFTED, score)],
            );
            assert_eq!(a.matches, vec![(0, 0)], "score {score}");
        }
        // Too little overlap with the last box: no match, a new track may start.
        let far = BBox::new(0.25, 0.1, 0.2, 0.2);
        let a = associate(&AssocConfig::default(), &tracks, &[det('d', far, 0.9)]);
        assert_eq!(a.matches, []);
        assert_eq!(a.new_tracks, vec![0]);
    }

    #[test]
    fn stationary_lost_tracks_win_over_tentative_ones() {
        let tracks = [
            track(Role::Tentative, A, A),
            track(Role::LostStationary, B, A),
        ];
        let a = associate(&AssocConfig::default(), &tracks, &[det('d', A, 0.9)]);
        assert_eq!(a.matches, vec![(1, 0)]);
        assert_eq!(a.unmatched_tracks, vec![0]);
    }

    #[test]
    fn tentative_tracks_take_only_high_scores() {
        let tracks = [track(Role::Tentative, A, A)];
        let a = associate(&AssocConfig::default(), &tracks, &[det('d', A, 0.4)]);
        assert_eq!(a.matches, []);
        let a = associate(&AssocConfig::default(), &tracks, &[det('d', A, 0.6)]);
        assert_eq!(a.matches, vec![(0, 0)]);
    }
}
