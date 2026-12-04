//! COCO class ids the detector keeps (person, bird, cat, dog) and their names.
//!
//! RF-DETR's `labels` output has 91 columns indexed by the COCO category id (index 0 is the
//! unused "N/A" slot), see `models/MODELS.md`.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

/// Number of label columns RF-DETR emits (COCO category ids 0..=90).
pub const COCO_LABELS: usize = 91;

/// An object class `DoggoDash` detects and tracks. Serialised in lowercase (`"dog"`), the same
/// strings the protocol, the database and the settings use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectClass {
    Person,
    Bird,
    Cat,
    Dog,
}

impl ObjectClass {
    /// Every class, in COCO id order. Also the default class list of the detector.
    pub const ALL: [Self; 4] = [Self::Person, Self::Bird, Self::Cat, Self::Dog];

    /// The classes the detector confuses on small, distant animals: the tracker associates
    /// them as one group and classes each track by the score-weighted vote of its detections.
    pub const SMALL_ANIMALS: [Self; 2] = [Self::Dog, Self::Cat];

    /// The COCO category id, which is also the column of RF-DETR's `labels` output.
    pub const fn coco_id(self) -> usize {
        match self {
            Self::Person => 1,
            Self::Bird => 16,
            Self::Cat => 17,
            Self::Dog => 18,
        }
    }

    /// The class for a COCO category id, if it is one `DoggoDash` knows.
    pub const fn from_coco_id(id: usize) -> Option<Self> {
        match id {
            1 => Some(Self::Person),
            16 => Some(Self::Bird),
            17 => Some(Self::Cat),
            18 => Some(Self::Dog),
            _ => None,
        }
    }

    /// The lowercase name (`"dog"`), as serialised.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Bird => "bird",
            Self::Cat => "cat",
            Self::Dog => "dog",
        }
    }
}

impl fmt::Display for ObjectClass {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

/// The error for a class name that is not one of [`ObjectClass::ALL`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("unknown object class {0:?} (expected person, bird, cat or dog)")]
pub struct UnknownClass(pub String);

impl FromStr for ObjectClass {
    type Err = UnknownClass;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::ALL
            .into_iter()
            .find(|c| c.name() == s)
            .ok_or_else(|| UnknownClass(s.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coco_ids_match_the_model_contract() {
        assert_eq!(ObjectClass::Person.coco_id(), 1);
        assert_eq!(ObjectClass::Bird.coco_id(), 16);
        assert_eq!(ObjectClass::Cat.coco_id(), 17);
        assert_eq!(ObjectClass::Dog.coco_id(), 18);
        for class in ObjectClass::ALL {
            assert_eq!(ObjectClass::from_coco_id(class.coco_id()), Some(class));
            assert!(class.coco_id() < COCO_LABELS);
        }
        assert_eq!(ObjectClass::from_coco_id(0), None);
        assert_eq!(ObjectClass::from_coco_id(3), None);
    }

    #[test]
    fn names_round_trip_through_str_and_serde() {
        for class in ObjectClass::ALL {
            assert_eq!(class.name().parse::<ObjectClass>(), Ok(class));
            assert_eq!(class.to_string(), class.name());
            let json = serde_json::to_string(&class).unwrap();
            assert_eq!(json, format!("\"{}\"", class.name()));
            assert_eq!(serde_json::from_str::<ObjectClass>(&json).unwrap(), class);
        }
        assert!("Dog".parse::<ObjectClass>().is_err());
        assert!("car".parse::<ObjectClass>().is_err());
    }
}
