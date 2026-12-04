//! The static mask: spots where a main-stream-only object never moved, so tile and crop
//! detections there are discarded before association.
//!
//! The main-stream tiles and crops (phase 2b) find small dogs the substream cannot see,
//! but also small static false positives (a statue, a pot) the substream never confirms.
//! Such a spot is masked when:
//! - a main-only track met the score rule but was held for the whole static hold without
//!   moving (see `lifecycle.rs`), or
//! - `drops_to_mask` unconfirmed main-only tracks were dropped at the same spot (`IoU` over
//!   `drop_iou`) within `drop_window_ms`.
//!
//! An entry lives `ttl_ms`; at most `max_entries` are kept (the oldest goes first). The mask
//! belongs to the current PTZ position and is cleared by every move. Substream detections
//! are never masked.

use super::geometry::BBox;

/// Static mask tuning; the defaults are the phase 2b design values.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StaticMaskConfig {
    /// How long an entry masks its spot.
    pub ttl_ms: i64,
    /// Entries kept at most; adding one more drops the oldest.
    pub max_entries: usize,
    /// A main-stream detection overlapping an entry by more than this `IoU` is discarded.
    pub match_iou: f64,
    /// Two drops (or a drop and an entry) are at the same spot above this `IoU`.
    pub drop_iou: f64,
    /// Unconfirmed main-only drops at one spot that mask it.
    pub drops_to_mask: usize,
    /// ... when they all happened within this long.
    pub drop_window_ms: i64,
}

impl Default for StaticMaskConfig {
    fn default() -> Self {
        Self {
            ttl_ms: 30 * 60 * 1_000,
            max_entries: 32,
            match_iou: 0.4,
            drop_iou: 0.5,
            drops_to_mask: 3,
            drop_window_ms: 2 * 60 * 1_000,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Entry {
    bbox: BBox,
    added_ms: i64,
}

/// The masked spots of one camera at its current position, and the recent drops.
#[derive(Debug, Default)]
pub(crate) struct StaticMask {
    entries: Vec<Entry>,
    drops: Vec<(i64, BBox)>,
}

impl StaticMask {
    /// Live entries.
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// Forget every entry and drop (the camera moved).
    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.drops.clear();
    }

    /// Forget entries past their TTL and drops past the window, at `ts_ms`.
    pub(crate) fn expire(&mut self, ts_ms: i64, config: &StaticMaskConfig) {
        self.entries.retain(|e| ts_ms - e.added_ms < config.ttl_ms);
        self.drops
            .retain(|&(dropped_ms, _)| ts_ms - dropped_ms <= config.drop_window_ms);
    }

    /// Whether a main-stream detection at `bbox` is discarded.
    pub(crate) fn masks(&self, bbox: BBox, config: &StaticMaskConfig) -> bool {
        self.entries
            .iter()
            .any(|e| e.bbox.iou(bbox) > config.match_iou)
    }

    /// Mask `bbox` from `ts_ms`. A spot already masked is renewed instead of added twice.
    pub(crate) fn add(&mut self, ts_ms: i64, bbox: BBox, config: &StaticMaskConfig) {
        if let Some(entry) = self
            .entries
            .iter_mut()
            .find(|e| e.bbox.iou(bbox) > config.drop_iou)
        {
            *entry = Entry {
                bbox,
                added_ms: ts_ms,
            };
            return;
        }
        if config.max_entries == 0 {
            return;
        }
        if self.entries.len() >= config.max_entries
            && let Some(oldest) = (0..self.entries.len()).min_by_key(|&i| self.entries[i].added_ms)
        {
            self.entries.swap_remove(oldest);
        }
        self.entries.push(Entry {
            bbox,
            added_ms: ts_ms,
        });
    }

    /// An unconfirmed main-only track was dropped at `bbox`; masks the spot once enough
    /// drops happened there within the window.
    pub(crate) fn note_drop(&mut self, ts_ms: i64, bbox: BBox, config: &StaticMaskConfig) {
        self.drops
            .retain(|&(dropped_ms, _)| ts_ms - dropped_ms <= config.drop_window_ms);
        self.drops.push((ts_ms, bbox));
        let same_spot = |b: &BBox| b.iou(bbox) > config.drop_iou;
        if self.drops.iter().filter(|(_, b)| same_spot(b)).count() >= config.drops_to_mask {
            self.drops.retain(|(_, b)| !same_spot(b));
            self.add(ts_ms, bbox, config);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPOT: BBox = BBox::new(0.4, 0.4, 0.05, 0.08);

    #[test]
    fn entries_mask_their_spot_until_the_ttl() {
        let config = StaticMaskConfig::default();
        let mut mask = StaticMask::default();
        mask.add(0, SPOT, &config);
        assert!(mask.masks(BBox::new(0.405, 0.4, 0.05, 0.08), &config));
        assert!(!mask.masks(BBox::new(0.6, 0.4, 0.05, 0.08), &config));
        // Masking the same spot again renews it rather than adding a second entry.
        mask.add(10_000, BBox::new(0.401, 0.4, 0.05, 0.08), &config);
        assert_eq!(mask.len(), 1);
        mask.expire(10_000 + config.ttl_ms - 1, &config);
        assert_eq!(mask.len(), 1);
        mask.expire(10_000 + config.ttl_ms, &config);
        assert_eq!(mask.len(), 0);
    }

    #[test]
    fn the_oldest_entry_makes_room() {
        let config = StaticMaskConfig {
            max_entries: 2,
            ..StaticMaskConfig::default()
        };
        let mut mask = StaticMask::default();
        let at = |x: f64| BBox::new(x, 0.1, 0.05, 0.05);
        mask.add(0, at(0.1), &config);
        mask.add(1, at(0.3), &config);
        mask.add(2, at(0.5), &config);
        assert_eq!(mask.len(), 2);
        assert!(!mask.masks(at(0.1), &config));
        assert!(mask.masks(at(0.3), &config) && mask.masks(at(0.5), &config));
    }

    #[test]
    fn three_drops_at_one_spot_within_the_window_mask_it() {
        let config = StaticMaskConfig::default();
        let mut mask = StaticMask::default();
        mask.note_drop(0, SPOT, &config);
        // Elsewhere: does not count.
        mask.note_drop(1_000, BBox::new(0.7, 0.4, 0.05, 0.08), &config);
        // Too late for the first drop's window.
        mask.note_drop(config.drop_window_ms + 1, SPOT, &config);
        mask.note_drop(config.drop_window_ms + 2, SPOT, &config);
        assert_eq!(mask.len(), 0);
        mask.note_drop(config.drop_window_ms + 3, SPOT, &config);
        assert_eq!(mask.len(), 1);
        assert!(mask.masks(SPOT, &config));
        mask.clear();
        assert_eq!(mask.len(), 0);
    }
}
