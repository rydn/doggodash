//! Vision analytics: RF-DETR detection through ort, per-class filters, `ByteTrack` tracking,
//! zones and PTZ gating, `DINOv2` crop embeddings for dog identity and frame-difference motion. Pure and I/O free apart
//! from the ort sessions and the model files they load.

pub mod classes;
pub mod detector;
pub mod embed;
pub mod fake;
pub mod motion;
pub mod postprocess;
pub mod preprocess;
pub mod rfdetr;
pub mod session;
pub mod tiling;
pub mod track;

/// The crate name, so the workspace has something to build and test.
pub const NAME: &str = env!("CARGO_PKG_NAME");

#[cfg(test)]
mod tests {
    #[test]
    fn name_is_set() {
        assert_eq!(super::NAME, "dd-vision");
    }
}
