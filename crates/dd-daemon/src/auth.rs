//! Request authentication for `GET /v1/health` and `GET /v1/ws`.
//!
//! Only Node calls the daemon: every request needs `Authorization: Bearer <DD_DAEMON_TOKEN>`
//! (compared in constant time), a `Host` of `127.0.0.1:<port>` or `localhost:<port>`, and no
//! `Origin` header at all (a browser always sends one on a WebSocket upgrade, so this blocks
//! cross-site and DNS-rebinding tricks).

use axum::http::{HeaderMap, StatusCode, header};
use subtle::ConstantTimeEq;

/// Shortest token the daemon accepts (Node sends 32 random bytes, base64url: 43 characters).
pub const MIN_TOKEN_LEN: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Missing or wrong bearer token.
    Unauthorized,
    /// An `Origin` header, or a `Host` that is not this loopback listener.
    Forbidden,
}

impl Refusal {
    pub const fn status(self) -> StatusCode {
        match self {
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::Forbidden => StatusCode::FORBIDDEN,
        }
    }
}

#[derive(Clone)]
pub struct Auth {
    token: Vec<u8>,
    hosts: [String; 2],
}

impl std::fmt::Debug for Auth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Auth")
            .field("token", &"<redacted>")
            .field("hosts", &self.hosts)
            .finish()
    }
}

impl Auth {
    /// `port` is the port the listener actually bound.
    pub fn new(token: &str, port: u16) -> Self {
        Self {
            token: token.as_bytes().to_vec(),
            hosts: [format!("127.0.0.1:{port}"), format!("localhost:{port}")],
        }
    }

    pub fn check(&self, headers: &HeaderMap) -> Result<(), Refusal> {
        if headers.contains_key(header::ORIGIN) {
            return Err(Refusal::Forbidden);
        }
        let host_ok = headers
            .get(header::HOST)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|h| self.hosts.iter().any(|ok| ok.eq_ignore_ascii_case(h)));
        if !host_ok {
            return Err(Refusal::Forbidden);
        }
        let presented = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.as_bytes().strip_prefix(b"Bearer "))
            .unwrap_or_default();
        if self.token_matches(presented) {
            Ok(())
        } else {
            Err(Refusal::Unauthorized)
        }
    }

    /// Constant time in the token's content (the length is not secret: Node's is fixed).
    fn token_matches(&self, presented: &[u8]) -> bool {
        !self.token.is_empty() && bool::from(self.token.as_slice().ct_eq(presented))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    const TOKEN: &str = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";

    fn headers(pairs: &[(header::HeaderName, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(k.clone(), HeaderValue::from_str(v).unwrap());
        }
        h
    }

    fn good() -> Vec<(header::HeaderName, &'static str)> {
        vec![
            (header::HOST, "127.0.0.1:1986"),
            (
                header::AUTHORIZATION,
                "Bearer 0123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
            ),
        ]
    }

    #[test]
    fn accepts_the_bearer_token_on_loopback_hosts() {
        let auth = Auth::new(TOKEN, 1986);
        assert_eq!(auth.check(&headers(&good())), Ok(()));
        let mut localhost = good();
        localhost[0].1 = "localhost:1986";
        assert_eq!(auth.check(&headers(&localhost)), Ok(()));
    }

    #[test]
    fn refuses_missing_wrong_or_malformed_tokens() {
        let auth = Auth::new(TOKEN, 1986);
        let mut h = good();
        h.pop();
        assert_eq!(auth.check(&headers(&h)), Err(Refusal::Unauthorized));
        for bad in [
            "Bearer 0123456789abcdefghijklmnopqrstuvwxyzABCDEF",
            "Bearer 0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH",
            "Bearer x123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
            "bearer 0123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
            "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
            "Bearer ",
        ] {
            let mut h = good();
            h[1].1 = bad;
            assert_eq!(
                auth.check(&headers(&h)),
                Err(Refusal::Unauthorized),
                "{bad}"
            );
        }
    }

    #[test]
    fn refuses_any_origin_and_foreign_hosts() {
        let auth = Auth::new(TOKEN, 1986);
        let mut h = good();
        h.push((header::ORIGIN, "http://127.0.0.1:1986"));
        assert_eq!(auth.check(&headers(&h)), Err(Refusal::Forbidden));
        for host in ["evil.example:1986", "127.0.0.1:1987", "127.0.0.1"] {
            let mut h = good();
            h[0].1 = host;
            assert_eq!(auth.check(&headers(&h)), Err(Refusal::Forbidden), "{host}");
        }
        let mut h = good();
        h.remove(0);
        assert_eq!(auth.check(&headers(&h)), Err(Refusal::Forbidden));
    }

    #[test]
    fn an_empty_token_never_matches() {
        let auth = Auth::new("", 1986);
        let mut h = good();
        h[1].1 = "Bearer ";
        assert_eq!(auth.check(&headers(&h)), Err(Refusal::Unauthorized));
    }

    #[test]
    fn debug_redacts_the_token() {
        assert!(!format!("{:?}", Auth::new(TOKEN, 1)).contains(TOKEN));
    }
}
