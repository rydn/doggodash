//! Audio analytics: bark detection on the camera audio.

pub mod analyser;
pub mod dsp;
pub mod episode;
pub mod model;

/// The crate name, so the workspace has something to build and test.
pub const NAME: &str = env!("CARGO_PKG_NAME");

#[cfg(test)]
mod tests {
    #[test]
    fn name_is_set() {
        assert_eq!(super::NAME, "dd-audio");
    }
}
