//! Per-class score and area filters, median-of-history confirmation, exclude masks.
//!
//! Frigate-derived: every detection must be inside its class's area bounds and outside the
//! exclude zones of the current preset before it reaches the tracker; a detection must
//! reach `min_score` to start a track; and a track is only confirmed (reported) once the
//! median of its last scores reaches `threshold`.

use std::collections::VecDeque;

use super::Observation;
use super::geometry::BBox;
use super::zones::ZoneSet;

/// Filter thresholds for one class.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClassFilter {
    /// Smallest box area, as a fraction of the frame.
    pub min_area: f64,
    /// Largest box area, as a fraction of the frame.
    pub max_area: f64,
    /// Lowest detection score that may start a track.
    pub min_score: f64,
    /// A track is confirmed once the median of its last scores reaches this.
    pub threshold: f64,
}

impl Default for ClassFilter {
    fn default() -> Self {
        Self {
            min_area: 0.0004,
            max_area: 0.6,
            min_score: 0.5,
            threshold: 0.7,
        }
    }
}

impl ClassFilter {
    /// Whether the box area is within bounds.
    pub fn area_ok(&self, bbox: BBox) -> bool {
        (self.min_area..=self.max_area).contains(&bbox.area())
    }
}

/// Filters for every class: per-class overrides on top of a default.
#[derive(Debug, Clone, PartialEq)]
pub struct FilterSettings<C> {
    /// Used for every class without an override.
    pub default: ClassFilter,
    /// Per-class overrides.
    pub per_class: Vec<(C, ClassFilter)>,
}

impl<C> Default for FilterSettings<C> {
    fn default() -> Self {
        Self {
            default: ClassFilter::default(),
            per_class: Vec::new(),
        }
    }
}

impl<C: Copy + Eq> FilterSettings<C> {
    /// Settings with `default` for every class.
    pub fn new(default: ClassFilter) -> Self {
        Self {
            default,
            per_class: Vec::new(),
        }
    }

    /// These settings with `filter` for `class` (replacing an earlier override).
    #[must_use]
    pub fn with_class(mut self, class: C, filter: ClassFilter) -> Self {
        self.per_class.retain(|(c, _)| *c != class);
        self.per_class.push((class, filter));
        self
    }

    /// The filter for `class`.
    pub fn get(&self, class: C) -> &ClassFilter {
        self.per_class
            .iter()
            .find(|(c, _)| *c == class)
            .map_or(&self.default, |(_, filter)| filter)
    }
}

/// Whether a detection may reach the tracker at all: a valid box and score, inside its
/// class's area bounds, and its bottom-centre outside every exclude zone of the preset.
pub(crate) fn admit<C: Copy + Eq>(
    filters: &FilterSettings<C>,
    zones: &ZoneSet<C>,
    obs: &Observation<C>,
) -> bool {
    obs.bbox.is_valid()
        && obs.score.is_finite()
        && filters.get(obs.class).area_ok(obs.bbox)
        && !zones.excludes(obs.class, obs.bbox.bottom_center())
}

/// The last scores of a track, for the median rule.
#[derive(Debug, Clone)]
pub(crate) struct ScoreHistory {
    scores: VecDeque<f64>,
    capacity: usize,
}

impl ScoreHistory {
    /// An empty history keeping the last `capacity` scores (at least one).
    pub(crate) fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            scores: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    pub(crate) fn push(&mut self, score: f64) {
        if self.scores.len() == self.capacity {
            self.scores.pop_front();
        }
        self.scores.push_back(score);
    }

    /// Median of the kept scores; `None` when empty.
    pub(crate) fn median(&self) -> Option<f64> {
        let mut scores: Vec<f64> = self.scores.iter().copied().collect();
        median(&mut scores)
    }
}

/// Median of `values` (the mean of the two middle ones for an even count, like Python's
/// `statistics.median`); `None` when empty. Sorts `values` in place.
pub fn median(values: &mut [f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    Some(if values.len().is_multiple_of(2) {
        f64::midpoint(values[mid - 1], values[mid])
    } else {
        values[mid]
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::track::Point;
    use crate::track::zones::{Zone, ZoneKind};

    fn close(a: Option<f64>, b: f64) -> bool {
        a.is_some_and(|a| (a - b).abs() < 1e-12)
    }

    #[test]
    fn median_of_odd_even_and_empty() {
        assert!(close(median(&mut [0.9, 0.1, 0.5]), 0.5));
        assert!(close(median(&mut [0.9, 0.1, 0.5, 0.7]), 0.6));
        assert!(median(&mut []).is_none());
    }

    #[test]
    fn history_keeps_the_last_scores() {
        let mut history = ScoreHistory::new(3);
        assert!(history.median().is_none());
        for score in [0.1, 0.2, 0.9, 0.8, 0.85] {
            history.push(score);
        }
        // Only 0.9, 0.8 and 0.85 are left.
        assert!(close(history.median(), 0.85));
    }

    #[test]
    fn area_bounds_and_per_class_overrides() {
        let filters = FilterSettings::default().with_class(
            'p',
            ClassFilter {
                min_area: 0.01,
                ..ClassFilter::default()
            },
        );
        let small = BBox::new(0.1, 0.1, 0.05, 0.05); // 0.0025
        assert!(filters.get('d').area_ok(small));
        assert!(!filters.get('p').area_ok(small));
        assert!(!filters.get('d').area_ok(BBox::new(0.0, 0.0, 0.01, 0.01)));
        assert!(!filters.get('d').area_ok(BBox::new(0.0, 0.0, 0.9, 0.9)));
        // A second override for the same class replaces the first.
        let filters = filters.with_class('p', ClassFilter::default());
        assert_eq!(filters.per_class.len(), 1);
        assert!(filters.get('p').area_ok(small));
    }

    #[test]
    fn admit_drops_invalid_and_masked_detections() {
        let filters = FilterSettings::<char>::default();
        let mut zones = ZoneSet::new(None);
        zones.replace(vec![Zone {
            id: 1,
            preset_id: None,
            kind: ZoneKind::Exclude,
            polygon: vec![
                Point::new(0.0, 0.5),
                Point::new(0.5, 0.5),
                Point::new(0.5, 1.0),
                Point::new(0.0, 1.0),
            ],
            inertia: 3,
            classes: Some(vec!['p']),
        }]);
        let at = |class, x| Observation {
            class,
            bbox: BBox::new(x, 0.5, 0.1, 0.2),
            score: 0.9,
        };
        // Bottom-centre (0.25, 0.7) is in the mask, which only applies to 'p'.
        assert!(!admit(&filters, &zones, &at('p', 0.2)));
        assert!(admit(&filters, &zones, &at('d', 0.2)));
        assert!(admit(&filters, &zones, &at('p', 0.7)));
        let mut nan = at('d', 0.7);
        nan.score = f64::NAN;
        assert!(!admit(&filters, &zones, &nan));
    }
}
