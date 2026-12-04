//! `YAMNet` classes and the dog kinds derived from them.
//!
//! Classes are resolved BY MID when the class map is loaded, never by index, so a re-export
//! that reorders the 521 rows cannot silently change what counts as a bark. The mapping from
//! `AudioSet` mids to kinds is data ([`TARGET_MIDS`]), so calibration or the head can change it
//! in one place.

use serde::{Deserialize, Serialize};

use super::TagError;

/// The class map committed next to the crate (`tools/export-yamnet` copies it from the pinned
/// `tensorflow/models` commit; Apache-2.0).
const YAMNET_CLASS_MAP: &str = include_str!("../../data/yamnet_class_map.csv");

/// Number of `YAMNet` classes (rows of the class map, columns of the `scores` output).
pub const YAMNET_CLASSES: usize = 521;

/// A dog vocalisation kind, as the protocol and the database name it.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Bark,
    Howl,
    Whine,
    Growl,
}

impl Kind {
    /// Every kind, in the fixed order used for ties and score arrays.
    pub const ALL: [Kind; 4] = [Kind::Bark, Kind::Howl, Kind::Whine, Kind::Growl];

    pub const fn as_str(self) -> &'static str {
        match self {
            Kind::Bark => "bark",
            Kind::Howl => "howl",
            Kind::Whine => "whine",
            Kind::Growl => "growl",
        }
    }

    /// Parses the lowercase name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == name)
    }
}

impl std::fmt::Display for Kind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What an `AudioSet` class contributes to.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Bark,
    Howl,
    Whine,
    Growl,
    /// The generic "Dog" class: kept on its own and also counted as a bark.
    Dog,
}

/// The `AudioSet` mids that make up the dog kinds.
pub const TARGET_MIDS: [(&str, Target); 7] = [
    ("/m/05tny_", Target::Bark),
    ("/m/07r_k2n", Target::Bark),  // Yip
    ("/m/07rc7d9", Target::Bark),  // Bow-wow
    ("/m/07qf0zm", Target::Howl),  // Howl
    ("/t/dd00136", Target::Whine), // Whimper (dog)
    ("/m/0ghcn6", Target::Growl),  // Growling
    ("/m/0bt9lr", Target::Dog),    // Dog (auxiliary)
];

/// Per-kind scores of one window, all in 0..1.
#[derive(Copy, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct KindScores {
    pub bark: f32,
    pub howl: f32,
    pub whine: f32,
    pub growl: f32,
    /// The generic "Dog" class on its own (never replaced by the head).
    pub dog: f32,
}

impl KindScores {
    pub const fn get(&self, kind: Kind) -> f32 {
        match kind {
            Kind::Bark => self.bark,
            Kind::Howl => self.howl,
            Kind::Whine => self.whine,
            Kind::Growl => self.growl,
        }
    }

    pub const fn set(&mut self, kind: Kind, value: f32) {
        match kind {
            Kind::Bark => self.bark = value,
            Kind::Howl => self.howl = value,
            Kind::Whine => self.whine = value,
            Kind::Growl => self.growl = value,
        }
    }

    /// Element-wise maximum (including `dog`).
    #[must_use]
    pub fn max(self, other: Self) -> Self {
        Self {
            bark: self.bark.max(other.bark),
            howl: self.howl.max(other.howl),
            whine: self.whine.max(other.whine),
            growl: self.growl.max(other.growl),
            dog: self.dog.max(other.dog),
        }
    }
}

/// The class map: names by index, and the column indices of every target mid.
#[derive(Debug, Clone)]
pub struct ClassMap {
    names: Vec<String>,
    targets: Vec<(usize, Target)>,
}

impl ClassMap {
    /// The committed `YAMNet` class map (521 rows, every target mid present).
    pub fn yamnet() -> Result<Self, TagError> {
        let map = Self::from_csv(YAMNET_CLASS_MAP)?;
        if map.len() != YAMNET_CLASSES {
            return Err(TagError::ClassMap(format!(
                "expected {YAMNET_CLASSES} classes, found {}",
                map.len()
            )));
        }
        Ok(map)
    }

    /// Parses `index,mid,display_name` rows (header first; display names may be quoted).
    /// Indices must run 0, 1, 2, … and every mid of [`TARGET_MIDS`] must be present.
    pub fn from_csv(csv: &str) -> Result<Self, TagError> {
        let mut names = Vec::new();
        let mut mids = Vec::new();
        for (line_no, line) in csv.lines().enumerate().skip(1) {
            let line = line.trim_end_matches('\r');
            if line.trim().is_empty() {
                continue;
            }
            let mut parts = line.splitn(3, ',');
            let (Some(index), Some(mid), Some(name)) = (parts.next(), parts.next(), parts.next())
            else {
                return Err(TagError::ClassMap(format!(
                    "line {}: expected index,mid,display_name",
                    line_no + 1
                )));
            };
            if index.trim().parse::<usize>().ok() != Some(names.len()) {
                return Err(TagError::ClassMap(format!(
                    "line {}: index {index:?} out of order",
                    line_no + 1
                )));
            }
            mids.push(mid.trim().to_owned());
            names.push(name.trim().trim_matches('"').to_owned());
        }
        let mut targets = Vec::with_capacity(TARGET_MIDS.len());
        for (mid, target) in TARGET_MIDS {
            let index = mids
                .iter()
                .position(|m| m == mid)
                .ok_or_else(|| TagError::ClassMap(format!("target mid {mid} is missing")))?;
            targets.push((index, target));
        }
        Ok(Self { names, targets })
    }

    pub fn len(&self) -> usize {
        self.names.len()
    }

    pub fn is_empty(&self) -> bool {
        self.names.is_empty()
    }

    /// Display name of a class index.
    pub fn name(&self, index: usize) -> Option<&str> {
        self.names.get(index).map(String::as_str)
    }

    /// Column indices of the target mids, in [`TARGET_MIDS`] order.
    pub fn targets(&self) -> &[(usize, Target)] {
        &self.targets
    }

    /// Kind scores from one row of class scores: each kind is the max over its mids, bark also
    /// takes the generic Dog class, and `dog` is Dog on its own. Missing columns count as 0.
    pub fn kinds(&self, scores: &[f32]) -> KindScores {
        let mut out = KindScores::default();
        for &(index, target) in &self.targets {
            let s = scores.get(index).copied().unwrap_or(0.0);
            match target {
                Target::Bark => out.bark = out.bark.max(s),
                Target::Howl => out.howl = out.howl.max(s),
                Target::Whine => out.whine = out.whine.max(s),
                Target::Growl => out.growl = out.growl.max(s),
                Target::Dog => {
                    out.dog = out.dog.max(s);
                    out.bark = out.bark.max(s);
                }
            }
        }
        out
    }
}

/// The three highest class scores as `(index, score)`, best first. Fewer than three classes
/// pad with `(0, 0.0)`; NaN scores are ignored.
pub fn top3(scores: &[f32]) -> [(u16, f32); 3] {
    let mut top = [(0u16, f32::NEG_INFINITY); 3];
    for (i, &s) in scores.iter().enumerate() {
        if s.is_nan() || s <= top[2].1 {
            continue;
        }
        let entry = (u16::try_from(i).unwrap_or(u16::MAX), s);
        if s > top[0].1 {
            top = [entry, top[0], top[1]];
        } else if s > top[1].1 {
            top = [top[0], entry, top[1]];
        } else {
            top[2] = entry;
        }
    }
    top.map(|(i, s)| if s.is_finite() { (i, s) } else { (0, 0.0) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_csv() -> String {
        let mut csv = String::from("index,mid,display_name\n");
        csv.push_str("0,/m/09x0r,Speech\n");
        csv.push_str("1,/m/0bt9lr,Dog\n");
        csv.push_str("2,/m/05tny_,Bark\n");
        csv.push_str("3,/m/07r_k2n,Yip\n");
        csv.push_str("4,/m/07qf0zm,Howl\n");
        csv.push_str("5,/m/07rc7d9,Bow-wow\n");
        csv.push_str("6,/m/0ghcn6,Growling\n");
        csv.push_str("7,/t/dd00136,\"Whimper (dog)\"\n");
        csv.push_str("8,/m/0chx_,\"Inside, small room\"\n");
        csv
    }

    #[test]
    fn resolves_targets_by_mid() {
        let map = ClassMap::from_csv(&tiny_csv()).unwrap();
        assert_eq!(map.len(), 9);
        assert_eq!(map.name(7), Some("Whimper (dog)"));
        assert_eq!(map.name(8), Some("Inside, small room"));
        let mut scores = vec![0.0; 9];
        scores[1] = 0.2; // Dog
        scores[3] = 0.6; // Yip
        scores[4] = 0.4; // Howl
        scores[6] = 0.1; // Growling
        scores[7] = 0.3; // Whimper
        let k = map.kinds(&scores);
        assert!((k.bark - 0.6).abs() < 1e-6);
        assert!((k.howl - 0.4).abs() < 1e-6);
        assert!((k.whine - 0.3).abs() < 1e-6);
        assert!((k.growl - 0.1).abs() < 1e-6);
        assert!((k.dog - 0.2).abs() < 1e-6);
        // Dog alone also lifts bark.
        let mut dog_only = vec![0.0; 9];
        dog_only[1] = 0.7;
        assert!((map.kinds(&dog_only).bark - 0.7).abs() < 1e-6);
    }

    #[test]
    fn rejects_bad_maps() {
        let missing = "index,mid,display_name\n0,/m/09x0r,Speech\n";
        assert!(matches!(
            ClassMap::from_csv(missing),
            Err(TagError::ClassMap(_))
        ));
        let out_of_order = tiny_csv().replace("3,/m/07r_k2n", "9,/m/07r_k2n");
        assert!(ClassMap::from_csv(&out_of_order).is_err());
    }

    #[test]
    fn committed_yamnet_map_has_all_targets() {
        let map = ClassMap::yamnet().unwrap();
        assert_eq!(map.len(), YAMNET_CLASSES);
        assert_eq!(map.targets().len(), TARGET_MIDS.len());
        let (dog, _) = map.targets()[6];
        assert_eq!(map.name(dog), Some("Dog"));
    }

    #[test]
    fn top3_orders_scores() {
        assert_eq!(
            top3(&[0.1, 0.9, 0.3, 0.8, f32::NAN]),
            [(1, 0.9), (3, 0.8), (2, 0.3)]
        );
        assert_eq!(top3(&[0.5]), [(0, 0.5), (0, 0.0), (0, 0.0)]);
    }

    #[test]
    fn kind_names_round_trip() {
        for k in Kind::ALL {
            assert_eq!(Kind::parse(k.as_str()), Some(k));
            assert_eq!(
                serde_json::to_string(&k).unwrap(),
                format!("\"{}\"", k.as_str())
            );
        }
        assert_eq!(Kind::parse("meow"), None);
    }
}
