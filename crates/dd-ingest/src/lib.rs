//! Camera ingest: one ffmpeg child per camera reads the go2rtc loopback RTSP sub stream and
//! emits 384x384 rgb24 frames at 10 fps; a sampler forwards 5 fps idle and 10 fps while a dog
//! track is active, through a latest-frame mailbox that counts drops. Where small-dog
//! detection runs, a second child per camera reads the main stream onto a 1280x720 canvas at
//! 5 fps ([`MAIN_CANVAS`]), sampled at the tile rate idle and the crop rate active.
//!
//! Typical use (the daemon's pipeline):
//! 1. [`args::Input::rtsp`] + [`args::ffmpeg_command`] (or [`args::main_canvas_command`])
//!    build the command (no credentials); it carries its [`frame::OutputSpec`].
//! 2. [`supervise::CameraIngest::start`] per enabled camera output, with one
//!    [`frame::Mailbox`] each (all sharing one [`frame::Wakeup`]) and a
//!    [`sampler::SamplerControl`].
//! 3. The inference thread takes frames round-robin and calls
//!    [`sampler::SamplerControl::set_dog_active`] after each one.
//! 4. Pause, disable or reconfigure: [`supervise::CameraIngest::stop`] (returns after ffmpeg
//!    exited), then start a new one to resume.

pub mod args;
pub mod audio;
pub mod clock;
pub mod frame;
pub mod reader;
pub mod sampler;
pub mod stderr;
pub mod supervise;

pub use args::{CommandSpec, HwAccel, Input, ffmpeg_command, main_canvas_command, output_command};
pub use audio::{
    AUDIO_RATE, AudioClock, AudioIngest, AudioIngestConfig, AudioStats, CHUNK_SAMPLES, PcmChunk,
    audio_command,
};
pub use frame::{Frame, MAIN_CANVAS, Mailbox, OutputSpec, SUB_OUTPUT, Wakeup};
pub use reader::StatsSnapshot;
pub use sampler::{SamplerConfig, SamplerControl};
pub use supervise::{
    CameraIngest, EventSink, IngestConfig, IngestEvent, IngestState, SupervisorTiming,
};
