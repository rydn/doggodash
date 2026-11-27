//! Camera ingest: pulls the go2rtc loopback RTSP sub streams and decodes frames for analytics. Phase 0 stub; phase 2 fills it.

/// The crate name, so the workspace has something to build and test.
pub const NAME: &str = env!("CARGO_PKG_NAME");

#[cfg(test)]
mod tests {
    #[test]
    fn name_is_set() {
        assert_eq!(super::NAME, "dd-ingest");
    }
}
