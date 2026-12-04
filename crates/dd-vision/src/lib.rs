//! Vision analytics: RF-DETR detection through ort, per-class filters, `ByteTrack` tracking,
//! zones and PTZ gating. Pure and I/O free apart from the ort session.

pub mod classes;
pub mod detector;
pub mod fake;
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
