//! Camera ingest: one ffmpeg child per camera reads the go2rtc loopback RTSP sub stream and
//! emits 384x384 rgb24 frames at 10 fps; a sampler forwards 5 fps idle and 10 fps while a dog
//! track is active, through a latest-frame mailbox that counts drops.
//!
//! Typical use (the daemon's pipeline):
//! 1. [`args::Input::rtsp`] + [`args::ffmpeg_command`] build the command (no credentials).
//! 2. [`supervise::CameraIngest::start`] per enabled camera, with one [`frame::Mailbox`] each
//!    (all sharing one [`frame::Wakeup`]) and a [`sampler::SamplerControl`].
//! 3. The inference thread takes frames round-robin and calls
//!    [`sampler::SamplerControl::set_dog_active`] after each one.
//! 4. Pause, disable or reconfigure: [`supervise::CameraIngest::stop`] (returns after ffmpeg
//!    exited), then start a new one to resume.

pub mod args;
pub mod clock;
pub mod frame;
pub mod reader;
pub mod sampler;
pub mod stderr;
pub mod supervise;

pub use args::{CommandSpec, DECODE_FPS, HwAccel, Input, ffmpeg_command};
pub use frame::{FRAME_BYTES, FRAME_HEIGHT, FRAME_WIDTH, Frame, Mailbox, Wakeup};
pub use reader::StatsSnapshot;
pub use sampler::{SamplerConfig, SamplerControl};
pub use supervise::{
    CameraIngest, EventSink, IngestConfig, IngestEvent, IngestState, SupervisorTiming,
};
