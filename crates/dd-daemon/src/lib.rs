//! The `DoggoDash` analytics daemon library: protocol, config, spool, the loopback HTTP and
//! WebSocket server, the camera pipeline, the audio pipeline and the identity embedder. `main.rs` is the thin binary over it, and the
//! integration tests in `tests/` use it directly.

pub mod audio;
pub mod auth;
pub mod behaviour;
pub mod config;
pub mod embed;
pub mod health;
pub mod lifecycle;
pub mod pipeline;
pub mod protocol;
pub mod server;
pub mod smalldog;
pub mod spool;
