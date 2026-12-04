//! Include and exclude zones per camera preset, with inertia.
//!
//! A zone is a polygon in normalised frame coordinates drawn on one PTZ preset (or, for a
//! camera without PTZ, on no preset). Only the zones of the camera's current preset apply,
//! so a PTZ camera that is off-preset has no zones and no exclude mask. A detection's
//! position is its box's bottom-centre point, where the animal stands. A track enters an
//! include zone after `inertia` consecutive observed frames inside it, and leaves after the
//! same number outside; the event carries the time of the first frame of that run.

use super::geometry::Point;

/// What a zone does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoneKind {
    /// Tracks inside it get zone enter and exit events.
    Include,
    /// A mask: detections inside it are dropped before tracking.
    Exclude,
}

/// One zone of a camera.
#[derive(Debug, Clone, PartialEq)]
pub struct Zone<C> {
    /// Database id, echoed in zone events.
    pub id: i64,
    /// The preset it was drawn on; `None` for a camera without PTZ.
    pub preset_id: Option<i64>,
    /// Include or exclude.
    pub kind: ZoneKind,
    /// Polygon vertices (3..32) in normalised frame coordinates.
    pub polygon: Vec<Point>,
    /// Consecutive observed frames inside (outside) before a track enters (exits); 0 counts as 1.
    pub inertia: u32,
    /// Only these classes; `None` for every class.
    pub classes: Option<Vec<C>>,
}

impl<C: Copy + Eq> Zone<C> {
    /// Whether the zone applies to `class`.
    pub fn applies_to(&self, class: C) -> bool {
        self.classes
            .as_ref()
            .is_none_or(|classes| classes.contains(&class))
    }

    /// Whether `point` is inside the polygon.
    pub fn contains(&self, point: Point) -> bool {
        point_in_polygon(point, &self.polygon)
    }
}

/// Even-odd ray casting. Polygons with fewer than three vertices contain nothing.
pub fn point_in_polygon(point: Point, polygon: &[Point]) -> bool {
    let Some(&last) = polygon.last() else {
        return false;
    };
    if polygon.len() < 3 {
        return false;
    }
    let mut inside = false;
    let mut prev = last;
    for &cur in polygon {
        // The edge straddles the horizontal line through the point (so cur.y != prev.y).
        if (cur.y > point.y) != (prev.y > point.y) {
            let cross_x = cur.x + (point.y - cur.y) * (prev.x - cur.x) / (prev.y - cur.y);
            if point.x < cross_x {
                inside = !inside;
            }
        }
        prev = cur;
    }
    inside
}

/// All zones of one camera, and the preset whose zones currently apply.
#[derive(Debug, Clone)]
pub(crate) struct ZoneSet<C> {
    zones: Vec<Zone<C>>,
    preset_id: Option<i64>,
}

impl<C: Copy + Eq> ZoneSet<C> {
    pub(crate) fn new(preset_id: Option<i64>) -> Self {
        Self {
            zones: Vec::new(),
            preset_id,
        }
    }

    pub(crate) fn replace(&mut self, zones: Vec<Zone<C>>) {
        self.zones = zones;
    }

    pub(crate) fn set_preset(&mut self, preset_id: Option<i64>) {
        self.preset_id = preset_id;
    }

    fn active(&self, kind: ZoneKind, class: C) -> impl Iterator<Item = &Zone<C>> {
        self.zones
            .iter()
            .filter(move |z| z.preset_id == self.preset_id && z.kind == kind && z.applies_to(class))
    }

    /// Whether `point` is masked for `class` at the current preset.
    pub(crate) fn excludes(&self, class: C, point: Point) -> bool {
        self.active(ZoneKind::Exclude, class)
            .any(|z| z.contains(point))
    }

    /// The include zones for `class` at the current preset.
    pub(crate) fn includes(&self, class: C) -> impl Iterator<Item = &Zone<C>> {
        self.active(ZoneKind::Include, class)
    }
}

/// A completed zone transition of one track.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ZoneChange {
    Enter { zone_id: i64, ts_ms: i64 },
    Exit { zone_id: i64, ts_ms: i64 },
}

/// One track's state in one include zone.
#[derive(Debug, Clone, Copy)]
struct Membership {
    zone_id: i64,
    inside: bool,
    /// Consecutive observed frames on the other side of the boundary.
    streak: u32,
    /// Time of the first frame of the current streak.
    streak_start_ms: i64,
}

impl Membership {
    /// When a track that is inside left (it stops now, last seen at `last_seen_ms`): an
    /// unfinished run of frames outside counts from its first frame.
    fn exit_ms(self, last_seen_ms: i64) -> i64 {
        if self.streak > 0 {
            self.streak_start_ms
        } else {
            last_seen_ms
        }
    }
}

/// The include-zone memberships of one track.
#[derive(Debug, Clone, Default)]
pub(crate) struct TrackZones {
    members: Vec<Membership>,
}

impl TrackZones {
    /// Feed one observed frame (the track's bottom-centre `point` at `ts_ms`); pushes the
    /// transitions it completes.
    pub(crate) fn observe<C: Copy + Eq>(
        &mut self,
        zones: &ZoneSet<C>,
        class: C,
        point: Point,
        ts_ms: i64,
        changes: &mut Vec<ZoneChange>,
    ) {
        for zone in zones.includes(class) {
            let index = if let Some(i) = self.members.iter().position(|m| m.zone_id == zone.id) {
                i
            } else {
                self.members.push(Membership {
                    zone_id: zone.id,
                    inside: false,
                    streak: 0,
                    streak_start_ms: ts_ms,
                });
                self.members.len() - 1
            };
            let member = &mut self.members[index];
            let inside = zone.contains(point);
            if inside == member.inside {
                member.streak = 0;
                continue;
            }
            if member.streak == 0 {
                member.streak_start_ms = ts_ms;
            }
            member.streak += 1;
            if member.streak >= zone.inertia.max(1) {
                member.inside = inside;
                member.streak = 0;
                let (zone_id, ts_ms) = (zone.id, member.streak_start_ms);
                changes.push(if inside {
                    ZoneChange::Enter { zone_id, ts_ms }
                } else {
                    ZoneChange::Exit { zone_id, ts_ms }
                });
            }
        }
    }

    /// Exits for every zone the track is in, for a track that ends (last seen at `last_seen_ms`).
    pub(crate) fn exits(&self, last_seen_ms: i64) -> impl Iterator<Item = ZoneChange> {
        self.members
            .iter()
            .filter(|m| m.inside)
            .map(move |m| ZoneChange::Exit {
                zone_id: m.zone_id,
                ts_ms: m.exit_ms(last_seen_ms),
            })
    }

    /// Entries for every zone the track is in, for a track that continues under a new id.
    pub(crate) fn entries(&self, ts_ms: i64) -> impl Iterator<Item = ZoneChange> {
        self.members
            .iter()
            .filter(|m| m.inside)
            .map(move |m| ZoneChange::Enter {
                zone_id: m.zone_id,
                ts_ms,
            })
    }

    /// Forget the zones that no longer apply (deleted, moved to another preset, class no
    /// longer listed), pushing an exit for each one the track was in.
    pub(crate) fn retain<C: Copy + Eq>(
        &mut self,
        zones: &ZoneSet<C>,
        class: C,
        last_seen_ms: i64,
        changes: &mut Vec<ZoneChange>,
    ) {
        self.members.retain(|m| {
            let keep = zones.includes(class).any(|z| z.id == m.zone_id);
            if !keep && m.inside {
                changes.push(ZoneChange::Exit {
                    zone_id: m.zone_id,
                    ts_ms: m.exit_ms(last_seen_ms),
                });
            }
            keep
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn square(x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<Point> {
        vec![
            Point::new(x0, y0),
            Point::new(x1, y0),
            Point::new(x1, y1),
            Point::new(x0, y1),
        ]
    }

    fn zone(id: i64, preset_id: Option<i64>, kind: ZoneKind, polygon: Vec<Point>) -> Zone<char> {
        Zone {
            id,
            preset_id,
            kind,
            polygon,
            inertia: 3,
            classes: None,
        }
    }

    #[test]
    fn point_in_polygon_square_triangle_and_concave() {
        let sq = square(0.2, 0.2, 0.6, 0.6);
        assert!(point_in_polygon(Point::new(0.4, 0.4), &sq));
        assert!(!point_in_polygon(Point::new(0.7, 0.4), &sq));
        assert!(!point_in_polygon(Point::new(0.4, 0.1), &sq));
        let triangle = [
            Point::new(0.0, 0.0),
            Point::new(1.0, 0.0),
            Point::new(0.0, 1.0),
        ];
        assert!(point_in_polygon(Point::new(0.2, 0.2), &triangle));
        assert!(!point_in_polygon(Point::new(0.6, 0.6), &triangle));
        // An L shape: the notch at the top right is outside.
        let l_shape = [
            Point::new(0.0, 0.0),
            Point::new(0.5, 0.0),
            Point::new(0.5, 0.5),
            Point::new(1.0, 0.5),
            Point::new(1.0, 1.0),
            Point::new(0.0, 1.0),
        ];
        assert!(point_in_polygon(Point::new(0.25, 0.25), &l_shape));
        assert!(point_in_polygon(Point::new(0.75, 0.75), &l_shape));
        assert!(!point_in_polygon(Point::new(0.75, 0.25), &l_shape));
        // Degenerate polygons contain nothing.
        assert!(!point_in_polygon(Point::new(0.0, 0.0), &[]));
        assert!(!point_in_polygon(Point::new(0.5, 0.5), &triangle[..2]));
    }

    #[test]
    fn zones_apply_per_preset_kind_and_class() {
        let mut set = ZoneSet::new(Some(1));
        let mut person_mask = zone(3, Some(1), ZoneKind::Exclude, square(0.0, 0.0, 0.5, 1.0));
        person_mask.classes = Some(vec!['p']);
        set.replace(vec![
            zone(1, Some(1), ZoneKind::Include, square(0.5, 0.0, 1.0, 1.0)),
            zone(2, Some(2), ZoneKind::Include, square(0.0, 0.0, 1.0, 1.0)),
            person_mask,
        ]);
        let ids =
            |set: &ZoneSet<char>, class| set.includes(class).map(|z| z.id).collect::<Vec<_>>();
        assert_eq!(ids(&set, 'd'), vec![1]);
        assert!(set.excludes('p', Point::new(0.25, 0.5)));
        assert!(!set.excludes('d', Point::new(0.25, 0.5)));
        set.set_preset(Some(2));
        assert_eq!(ids(&set, 'd'), vec![2]);
        assert!(!set.excludes('p', Point::new(0.25, 0.5)));
        // Off-preset: nothing applies.
        set.set_preset(None);
        assert_eq!(ids(&set, 'd'), Vec::<i64>::new());
    }

    #[test]
    fn inertia_delays_enter_and_exit_and_backdates_them() {
        let mut set = ZoneSet::new(None);
        set.replace(vec![zone(
            7,
            None,
            ZoneKind::Include,
            square(0.5, 0.0, 1.0, 1.0),
        )]);
        let mut track = TrackZones::default();
        let mut changes = Vec::new();
        let mut feed = |x: f64, ts: i64, changes: &mut Vec<ZoneChange>| {
            track.observe(&set, 'd', Point::new(x, 0.5), ts, changes);
        };
        // Two frames inside, one outside: not enough to enter.
        feed(0.6, 0, &mut changes);
        feed(0.6, 100, &mut changes);
        feed(0.4, 200, &mut changes);
        assert_eq!(changes, []);
        // Three frames inside: enters, dated at the first of them.
        for ts in [300, 400, 500] {
            feed(0.7, ts, &mut changes);
        }
        assert_eq!(
            changes,
            vec![ZoneChange::Enter {
                zone_id: 7,
                ts_ms: 300
            }]
        );
        // Out for two frames, back in: no exit.
        feed(0.3, 600, &mut changes);
        feed(0.3, 700, &mut changes);
        feed(0.7, 800, &mut changes);
        assert_eq!(changes.len(), 1);
        // Out for three frames: exits, dated at the first frame outside.
        for ts in [900, 1000, 1100] {
            feed(0.3, ts, &mut changes);
        }
        assert_eq!(
            changes[1],
            ZoneChange::Exit {
                zone_id: 7,
                ts_ms: 900
            }
        );
    }

    #[test]
    fn ending_inside_exits_at_the_start_of_an_unfinished_exit() {
        let mut set = ZoneSet::new(None);
        set.replace(vec![zone(
            7,
            None,
            ZoneKind::Include,
            square(0.5, 0.0, 1.0, 1.0),
        )]);
        let mut track = TrackZones::default();
        let mut changes = Vec::new();
        for ts in [0, 100, 200] {
            track.observe(&set, 'd', Point::new(0.7, 0.5), ts, &mut changes);
        }
        assert_eq!(
            track.exits(250).collect::<Vec<_>>(),
            vec![ZoneChange::Exit {
                zone_id: 7,
                ts_ms: 250
            }]
        );
        assert_eq!(
            track.entries(300).collect::<Vec<_>>(),
            vec![ZoneChange::Enter {
                zone_id: 7,
                ts_ms: 300
            }]
        );
        track.observe(&set, 'd', Point::new(0.2, 0.5), 300, &mut changes);
        assert_eq!(
            track.exits(400).collect::<Vec<_>>(),
            vec![ZoneChange::Exit {
                zone_id: 7,
                ts_ms: 300
            }]
        );
        // The zone is deleted: the track leaves it.
        set.replace(Vec::new());
        let mut removed = Vec::new();
        track.retain(&set, 'd', 400, &mut removed);
        assert_eq!(
            removed,
            vec![ZoneChange::Exit {
                zone_id: 7,
                ts_ms: 300
            }]
        );
        assert_eq!(track.exits(500).count(), 0);
    }
}
