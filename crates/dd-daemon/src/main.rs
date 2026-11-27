//! The `DoggoDash` analytics daemon. It will talk to the Node server over HTTP + WebSocket.
//! Phase 0 stub; phase 2 fills it.

fn banner() -> String {
    format!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"))
}

fn main() {
    println!("{}", banner());
}

#[cfg(test)]
mod tests {
    #[test]
    fn banner_has_name_and_version() {
        assert_eq!(super::banner(), "dd-daemon 0.0.0");
    }
}
