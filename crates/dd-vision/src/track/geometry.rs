//! Normalised geometry: points and boxes in fractions of the source frame (0..1, top-left
//! origin), `IoU`, and distances relative to the frame diagonal.

/// A point in normalised frame coordinates.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    /// 0 is the left edge, 1 the right edge.
    pub x: f64,
    /// 0 is the top edge, 1 the bottom edge.
    pub y: f64,
}

impl Point {
    /// The point (`x`, `y`).
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    /// Distance to `other` as a fraction of the frame diagonal, for a frame `aspect` times
    /// wider than it is high (16:9 for the cameras' substream). Normalised coordinates
    /// squash the frame into a square, so x is stretched back first.
    pub fn frame_distance(self, other: Self, aspect: f64) -> f64 {
        let dx = (self.x - other.x) * aspect;
        let dy = self.y - other.y;
        dx.hypot(dy) / aspect.hypot(1.0)
    }
}

/// An axis-aligned box in normalised frame coordinates: top-left corner, width and height
/// (the layout of the protocol's `box: [x, y, w, h]`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BBox {
    /// Left edge.
    pub x: f64,
    /// Top edge.
    pub y: f64,
    /// Width.
    pub w: f64,
    /// Height.
    pub h: f64,
}

impl BBox {
    /// The box with top-left corner (`x`, `y`), width `w` and height `h`.
    pub const fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { x, y, w, h }
    }

    /// From `[x, y, w, h]`.
    pub const fn from_array([x, y, w, h]: [f64; 4]) -> Self {
        Self { x, y, w, h }
    }

    /// As `[x, y, w, h]`.
    pub const fn to_array(self) -> [f64; 4] {
        [self.x, self.y, self.w, self.h]
    }

    /// Finite, with a positive width and height.
    pub fn is_valid(self) -> bool {
        self.to_array().iter().all(|v| v.is_finite()) && self.w > 0.0 && self.h > 0.0
    }

    /// Area as a fraction of the frame.
    pub fn area(self) -> f64 {
        self.w.max(0.0) * self.h.max(0.0)
    }

    /// Centre point.
    pub fn center(self) -> Point {
        Point::new(self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    /// Bottom-centre point: where an animal stands, used for zones and the exclude mask.
    pub fn bottom_center(self) -> Point {
        Point::new(self.x + self.w / 2.0, self.y + self.h)
    }

    /// Area of the overlap of the two boxes (0 when they do not overlap).
    pub fn intersection(self, other: Self) -> f64 {
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = (self.x + self.w).min(other.x + other.w);
        let bottom = (self.y + self.h).min(other.y + other.h);
        (right - left).max(0.0) * (bottom - top).max(0.0)
    }

    /// Intersection over union; 0 when the boxes do not overlap or are empty.
    pub fn iou(self, other: Self) -> f64 {
        let inter = self.intersection(other);
        let union = self.area() + other.area() - inter;
        if union > 0.0 { inter / union } else { 0.0 }
    }

    /// Intersection over the smaller box's area: 1 when one box lies inside the other, 0
    /// when they do not overlap or either is empty.
    pub fn containment(self, other: Self) -> f64 {
        let smaller = self.area().min(other.area());
        if smaller > 0.0 {
            self.intersection(other) / smaller
        } else {
            0.0
        }
    }

    /// (centre x, centre y, aspect w/h, height): the Kalman filter's measurement.
    pub(crate) fn to_xyah(self) -> [f64; 4] {
        let center = self.center();
        [center.x, center.y, self.w / self.h, self.h]
    }

    /// Inverse of [`Self::to_xyah`]; a degenerate estimate keeps a tiny positive size.
    pub(crate) fn from_xyah([cx, cy, aspect, height]: [f64; 4]) -> Self {
        let h = height.max(1e-6);
        let w = (aspect * h).max(1e-6);
        Self::new(cx - w / 2.0, cy - h / 2.0, w, h)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn iou_of_identical_disjoint_and_half_overlapping_boxes() {
        let a = BBox::new(0.1, 0.1, 0.2, 0.2);
        assert!(close(a.iou(a), 1.0));
        assert!(close(a.iou(BBox::new(0.5, 0.5, 0.2, 0.2)), 0.0));
        // Shifted by half its width: intersection 0.02, union 0.06.
        assert!(close(a.iou(BBox::new(0.2, 0.1, 0.2, 0.2)), 1.0 / 3.0));
        // Touching edges do not overlap.
        assert!(close(a.iou(BBox::new(0.3, 0.1, 0.2, 0.2)), 0.0));
        // An empty box overlaps nothing.
        assert!(close(a.iou(BBox::new(0.1, 0.1, 0.0, 0.2)), 0.0));
    }

    #[test]
    fn xyah_round_trip_and_points() {
        let b = BBox::new(0.25, 0.4, 0.1, 0.3);
        let xyah = b.to_xyah();
        assert!(close(xyah[0], 0.3) && close(xyah[1], 0.55) && close(xyah[3], 0.3));
        let back = BBox::from_xyah(xyah);
        for (x, y) in back.to_array().into_iter().zip(b.to_array()) {
            assert!(close(x, y));
        }
        let bottom = b.bottom_center();
        assert!(close(bottom.x, 0.3) && close(bottom.y, 0.7));
        assert_eq!(BBox::from_array(b.to_array()), b);
    }

    #[test]
    fn validity() {
        assert!(BBox::new(0.0, 0.0, 0.1, 0.1).is_valid());
        assert!(!BBox::new(0.0, 0.0, 0.0, 0.1).is_valid());
        assert!(!BBox::new(f64::NAN, 0.0, 0.1, 0.1).is_valid());
        assert!(!BBox::new(0.0, 0.0, 0.1, f64::INFINITY).is_valid());
    }

    #[test]
    fn frame_distance_is_relative_to_the_diagonal() {
        let a = Point::new(0.0, 0.0);
        // Corner to corner is the whole diagonal whatever the aspect.
        assert!(close(
            a.frame_distance(Point::new(1.0, 1.0), 16.0 / 9.0),
            1.0
        ));
        assert!(close(a.frame_distance(Point::new(1.0, 1.0), 1.0), 1.0));
        // Across the full width of a 16:9 frame: 16 / sqrt(16^2 + 9^2).
        let across = a.frame_distance(Point::new(1.0, 0.0), 16.0 / 9.0);
        assert!(close(across, 16.0 / 16.0_f64.hypot(9.0)));
    }
}
