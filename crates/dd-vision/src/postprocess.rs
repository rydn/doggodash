//! RF-DETR output decoding: sigmoid, class filter, box conversion, dedupe.
//!
//! Outputs (`models/MODELS.md`): `dets` `[1, Q, 4]` as (cx, cy, w, h) normalised to the model
//! input, `labels` `[1, Q, 91]` raw logits indexed by COCO category id. DETR needs no NMS, but
//! one animal can come out of two queries as both dog and cat, so a class-agnostic dedupe keeps
//! the higher score of any pair overlapping by more than `dedupe_iou`.

use serde::{Deserialize, Serialize};

use crate::classes::ObjectClass;
use crate::detector::{BBox, DetectError, Detection};

/// Lowest score a detection needs to leave the detector. `ByteTrack`'s low-score pass uses
/// detections between this floor and the tracker's high threshold.
pub const DEFAULT_SCORE_FLOOR: f32 = 0.25;
/// Overlap above which two detections are taken to be the same object.
pub const DEFAULT_DEDUPE_IOU: f32 = 0.8;

/// Decoding settings (part of the daemon's detection settings).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PostprocessConfig {
    /// Classes to keep; every other class is ignored. Empty keeps nothing.
    pub classes: Vec<ObjectClass>,
    pub score_floor: f32,
    pub dedupe_iou: f32,
}

impl Default for PostprocessConfig {
    fn default() -> Self {
        Self {
            classes: ObjectClass::ALL.to_vec(),
            score_floor: DEFAULT_SCORE_FLOOR,
            dedupe_iou: DEFAULT_DEDUPE_IOU,
        }
    }
}

fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

/// Decodes one image's outputs. `boxes` is `Q * 4` values, `logits` is `Q * num_classes`.
/// For each query the best wanted class wins (by logit, so the sigmoid runs once per query);
/// boxes are clamped to the frame and degenerate ones dropped. Sorted by score, highest first.
pub fn decode(
    boxes: &[f32],
    logits: &[f32],
    num_classes: usize,
    config: &PostprocessConfig,
) -> Result<Vec<Detection>, DetectError> {
    if num_classes == 0 || !logits.len().is_multiple_of(num_classes) {
        return Err(DetectError::Output(format!(
            "labels has {} values, not a multiple of {num_classes} classes",
            logits.len()
        )));
    }
    let queries = logits.len() / num_classes;
    if boxes.len() != queries * 4 {
        return Err(DetectError::Output(format!(
            "dets has {} values, expected {} for {queries} queries",
            boxes.len(),
            queries * 4
        )));
    }
    if let Some(class) = config.classes.iter().find(|c| c.coco_id() >= num_classes) {
        return Err(DetectError::Output(format!(
            "labels has {num_classes} classes, too few for {class} (COCO id {})",
            class.coco_id()
        )));
    }

    let mut detections = Vec::new();
    for (row, b) in logits
        .chunks_exact(num_classes)
        .zip(boxes.as_chunks::<4>().0)
    {
        let mut best: Option<(ObjectClass, f32)> = None;
        for &class in &config.classes {
            let logit = row[class.coco_id()];
            if best.is_none_or(|(_, l)| logit > l) {
                best = Some((class, logit));
            }
        }
        let Some((class, logit)) = best else { break };
        let score = sigmoid(logit);
        if score.is_nan() || score < config.score_floor || b.iter().any(|v| !v.is_finite()) {
            continue;
        }
        let bbox = BBox::from_centre(b[0], b[1], b[2], b[3]).clamped();
        if bbox.area() <= 0.0 {
            continue;
        }
        detections.push(Detection::new(class, score, bbox));
    }
    detections.sort_by(|a, b| b.score.total_cmp(&a.score));
    Ok(dedupe(detections, config.dedupe_iou))
}

/// Greedy class-agnostic dedupe over detections sorted by score (highest first): drops any
/// detection overlapping an already kept one by more than `max_iou`.
pub fn dedupe(sorted: Vec<Detection>, max_iou: f32) -> Vec<Detection> {
    let mut kept: Vec<Detection> = Vec::with_capacity(sorted.len());
    for d in sorted {
        if kept.iter().all(|k| k.bbox.iou(&d.bbox) <= max_iou) {
            kept.push(d);
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::classes::COCO_LABELS;

    /// Inverse sigmoid, to write tensors in terms of scores.
    fn logit(p: f32) -> f32 {
        (p / (1.0 - p)).ln()
    }

    /// Q queries, every logit very negative (score ~0) unless set.
    struct Outputs {
        boxes: Vec<f32>,
        logits: Vec<f32>,
    }

    impl Outputs {
        fn new(queries: usize) -> Self {
            Self {
                boxes: [0.5, 0.5, 0.1, 0.1].repeat(queries),
                logits: vec![-20.0; queries * COCO_LABELS],
            }
        }

        fn set(&mut self, q: usize, coco_id: usize, score: f32, cxcywh: [f32; 4]) -> &mut Self {
            self.logits[q * COCO_LABELS + coco_id] = logit(score);
            self.boxes[q * 4..q * 4 + 4].copy_from_slice(&cxcywh);
            self
        }

        fn decode(&self, config: &PostprocessConfig) -> Vec<Detection> {
            decode(&self.boxes, &self.logits, COCO_LABELS, config).unwrap()
        }
    }

    const NONE: [Detection; 0] = [];

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn applies_sigmoid_and_converts_centre_boxes() {
        let mut out = Outputs::new(300);
        out.set(7, 18, 0.9, [0.5, 0.6, 0.2, 0.4]);
        let dets = out.decode(&PostprocessConfig::default());
        assert_eq!(dets.len(), 1);
        let d = dets[0];
        assert_eq!(d.class, ObjectClass::Dog);
        assert!(close(d.score, 0.9));
        assert!(close(d.bbox.x, 0.4) && close(d.bbox.y, 0.4));
        assert!(close(d.bbox.w, 0.2) && close(d.bbox.h, 0.4));
    }

    #[test]
    fn ignores_unwanted_classes_even_with_higher_scores() {
        let mut out = Outputs::new(4);
        // Query 0: car (COCO 3) at 0.99 beats dog at 0.6 in the raw logits.
        out.set(0, 3, 0.99, [0.3, 0.3, 0.2, 0.2]);
        out.set(0, 18, 0.6, [0.3, 0.3, 0.2, 0.2]);
        // Query 1: only a car.
        out.set(1, 3, 0.95, [0.7, 0.7, 0.2, 0.2]);
        let dets = out.decode(&PostprocessConfig::default());
        assert_eq!(dets.len(), 1);
        assert_eq!(dets[0].class, ObjectClass::Dog);
        assert!(close(dets[0].score, 0.6));
    }

    #[test]
    fn picks_the_best_wanted_class_per_query() {
        let mut out = Outputs::new(1);
        out.set(0, 17, 0.55, [0.5, 0.5, 0.2, 0.2]);
        out.set(0, 18, 0.7, [0.5, 0.5, 0.2, 0.2]);
        let dets = out.decode(&PostprocessConfig::default());
        assert_eq!(dets.len(), 1);
        assert_eq!(dets[0].class, ObjectClass::Dog);

        // With dog not wanted, the same query is a cat.
        let cats = PostprocessConfig {
            classes: vec![ObjectClass::Cat, ObjectClass::Person],
            ..PostprocessConfig::default()
        };
        let dets = out.decode(&cats);
        assert_eq!(dets[0].class, ObjectClass::Cat);
        assert!(close(dets[0].score, 0.55));
    }

    #[test]
    fn drops_scores_below_the_floor() {
        let mut out = Outputs::new(3);
        out.set(0, 18, 0.24, [0.2, 0.2, 0.1, 0.1]);
        out.set(1, 1, 0.26, [0.5, 0.5, 0.1, 0.1]);
        out.set(2, 16, 0.5, [0.8, 0.8, 0.1, 0.1]);
        let dets = out.decode(&PostprocessConfig::default());
        let classes: Vec<_> = dets.iter().map(|d| d.class).collect();
        assert_eq!(classes, [ObjectClass::Bird, ObjectClass::Person]);
    }

    #[test]
    fn sorts_by_score_and_dedupes_class_agnostically() {
        let mut out = Outputs::new(4);
        // The same animal as dog (0.8) and cat (0.6): IoU ~0.9 > 0.8, the cat is dropped.
        out.set(0, 17, 0.6, [0.5, 0.5, 0.2, 0.2]);
        out.set(1, 18, 0.8, [0.505, 0.5, 0.2, 0.2]);
        // A second dog next to it (IoU 0) stays.
        out.set(2, 18, 0.7, [0.1, 0.1, 0.1, 0.1]);
        // A person overlapping the dog by ~0.5 stays (a person walking the dog).
        out.set(3, 1, 0.9, [0.6, 0.5, 0.2, 0.2]);
        let dets = out.decode(&PostprocessConfig::default());
        let got: Vec<_> = dets
            .iter()
            .map(|d| (d.class, (d.score * 10.0).round()))
            .collect();
        assert_eq!(
            got,
            [
                (ObjectClass::Person, 9.0),
                (ObjectClass::Dog, 8.0),
                (ObjectClass::Dog, 7.0)
            ]
        );
    }

    #[test]
    fn clamps_boxes_and_drops_degenerate_ones() {
        let mut out = Outputs::new(3);
        out.set(0, 18, 0.9, [0.05, 0.95, 0.2, 0.2]);
        out.set(1, 18, 0.8, [0.5, 0.5, 0.0, 0.2]);
        out.set(2, 18, 0.7, [1.5, 0.5, 0.2, 0.2]);
        let dets = out.decode(&PostprocessConfig::default());
        assert_eq!(dets.len(), 1);
        let b = dets[0].bbox;
        assert!(close(b.x, 0.0) && close(b.w, 0.15) && close(b.y, 0.85) && close(b.h, 0.15));
    }

    #[test]
    fn skips_non_finite_boxes() {
        let mut out = Outputs::new(1);
        out.set(0, 18, 0.9, [f32::NAN, 0.5, 0.1, 0.1]);
        assert_eq!(out.decode(&PostprocessConfig::default()), NONE);
    }

    #[test]
    fn empty_class_list_keeps_nothing() {
        let mut out = Outputs::new(1);
        out.set(0, 18, 0.9, [0.5, 0.5, 0.1, 0.1]);
        let none = PostprocessConfig {
            classes: vec![],
            ..PostprocessConfig::default()
        };
        assert_eq!(out.decode(&none), NONE);
    }

    #[test]
    fn rejects_mismatched_shapes() {
        let config = PostprocessConfig::default();
        assert!(decode(&[0.0; 8], &[0.0; 91], 91, &config).is_err());
        assert!(decode(&[0.0; 4], &[0.0; 90], 91, &config).is_err());
        assert!(decode(&[0.0; 4], &[0.0; 10], 10, &config).is_err());
        assert!(decode(&[], &[], 0, &config).is_err());
        assert_eq!(decode(&[], &[], 91, &config).unwrap(), NONE);
    }

    #[test]
    fn config_deserialises_with_defaults() {
        let c: PostprocessConfig = serde_json::from_str(r#"{"classes":["dog"]}"#).unwrap();
        assert_eq!(c.classes, [ObjectClass::Dog]);
        assert!(close(c.score_floor, DEFAULT_SCORE_FLOOR));
        assert!(close(c.dedupe_iou, DEFAULT_DEDUPE_IOU));
    }
}
