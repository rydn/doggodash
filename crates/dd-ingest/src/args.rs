//! ffmpeg argument builder for one camera input (no credentials ever reach argv).
//!
//! Every camera is decoded to 384x384 rgb24 at a constant 10 fps: the stretch (bilinear, no
//! letterbox) is the detector's input contract, so normalised boxes map 1:1 back onto the 16:9
//! frame. Rate control happens after decode, in the sampler.

use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::frame::{FRAME_HEIGHT, FRAME_WIDTH};

/// Frames per second ffmpeg emits for every camera (the sampler forwards a subset).
pub const DECODE_FPS: u32 = 10;

/// RTSP socket I/O timeout in microseconds (ffmpeg 8's rtsp demuxer `-timeout`), the same as
/// the recorder: shorter than a typical Wi-Fi blip, so "Failed reading RTSP data" is logged
/// before go2rtc resumes the upstream session and the supervisor restarts ffmpeg on it.
pub const RTSP_IO_TIMEOUT_US: u64 = 5_000_000;

/// Decoder choice. Software decode of a 640x360 H.264 sub stream costs 2-3 % of one core;
/// `videotoolbox` exists so the soak can compare.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HwAccel {
    #[default]
    None,
    VideoToolbox,
}

/// What ffmpeg reads.
#[derive(Clone, PartialEq, Eq)]
pub enum Input {
    /// go2rtc loopback restream, e.g. `rtsp://127.0.0.1:8554/garden_sub?video`.
    Rtsp(String),
    /// A lavfi source graph read in real time (`-re`), for tests and the fake pipeline.
    Lavfi(String),
}

impl Input {
    /// An RTSP input. Refuses a URL with user info: credentials must never reach argv (`ps`
    /// shows them to every local user), and go2rtc's loopback listener needs none.
    pub fn rtsp(url: impl Into<String>) -> Result<Self, ArgsError> {
        let url = url.into();
        if !url.starts_with("rtsp://") {
            return Err(ArgsError::NotRtsp);
        }
        if has_userinfo(&url) {
            return Err(ArgsError::CredentialsInUrl);
        }
        Ok(Self::Rtsp(url))
    }

    /// A real-time lavfi source, e.g. `testsrc2=size=640x360:rate=20`.
    pub fn lavfi(graph: impl Into<String>) -> Self {
        Self::Lavfi(graph.into())
    }
}

impl fmt::Debug for Input {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rtsp(url) => f.debug_tuple("Rtsp").field(&redact_url(url)).finish(),
            Self::Lavfi(graph) => f.debug_tuple("Lavfi").field(graph).finish(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ArgsError {
    #[error("camera input must be an rtsp:// URL")]
    NotRtsp,
    #[error("camera input URL must not contain credentials")]
    CredentialsInUrl,
}

/// A program and its arguments; the supervisor spawns exactly this.
#[derive(Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
}

impl fmt::Debug for CommandSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let args: Vec<String> = self.args.iter().map(|a| redact_url(a)).collect();
        f.debug_struct("CommandSpec")
            .field("program", &self.program)
            .field("args", &args)
            .finish()
    }
}

/// The video filter: constant 10 fps, stretched to the model input, packed rgb24.
pub fn video_filter() -> String {
    format!("fps={DECODE_FPS},scale={FRAME_WIDTH}:{FRAME_HEIGHT}:flags=bilinear,format=rgb24")
}

/// The ffmpeg command of one camera:
/// `ffmpeg -hide_banner -nostdin -nostats -loglevel warning -rtsp_transport tcp -timeout 5000000
/// -i <url> -an -sn -dn -vf fps=10,scale=384:384:flags=bilinear,format=rgb24 -f rawvideo
/// -pix_fmt rgb24 pipe:1`.
pub fn ffmpeg_command(program: impl Into<PathBuf>, input: &Input, hwaccel: HwAccel) -> CommandSpec {
    let mut args: Vec<String> = [
        "-hide_banner",
        "-nostdin",
        "-nostats",
        "-loglevel",
        "warning",
    ]
    .map(String::from)
    .to_vec();
    match input {
        Input::Rtsp(url) => {
            args.extend(["-rtsp_transport".into(), "tcp".into()]);
            args.extend(["-timeout".into(), RTSP_IO_TIMEOUT_US.to_string()]);
            if hwaccel == HwAccel::VideoToolbox {
                args.extend(["-hwaccel".into(), "videotoolbox".into()]);
            }
            args.extend(["-i".into(), url.clone()]);
        }
        Input::Lavfi(graph) => {
            args.extend(["-re", "-f", "lavfi", "-i"].map(String::from));
            args.push(graph.clone());
        }
    }
    args.extend(["-an", "-sn", "-dn", "-vf"].map(String::from));
    args.push(video_filter());
    args.extend(["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"].map(String::from));
    CommandSpec {
        program: program.into(),
        args,
    }
}

fn has_userinfo(url: &str) -> bool {
    let Some((_, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    authority.contains('@')
}

/// `scheme://user:pass@host/...` -> `scheme://***@host/...`, for logs. Other text unchanged.
pub fn redact_url(text: &str) -> String {
    let Some((scheme, rest)) = text.split_once("://") else {
        return text.to_owned();
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    match rest[..authority_end].rfind('@') {
        Some(at) => format!("{scheme}://***@{}", &rest[at + 1..]),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rtsp_args_match_the_design() {
        let input = Input::rtsp("rtsp://127.0.0.1:8554/garden_sub?video").unwrap();
        let cmd = ffmpeg_command("/opt/homebrew/bin/ffmpeg", &input, HwAccel::None);
        assert_eq!(cmd.program, PathBuf::from("/opt/homebrew/bin/ffmpeg"));
        assert_eq!(
            cmd.args.join(" "),
            "-hide_banner -nostdin -nostats -loglevel warning -rtsp_transport tcp -timeout 5000000 \
             -i rtsp://127.0.0.1:8554/garden_sub?video -an -sn -dn \
             -vf fps=10,scale=384:384:flags=bilinear,format=rgb24 -f rawvideo -pix_fmt rgb24 pipe:1"
        );
    }

    #[test]
    fn videotoolbox_goes_before_the_input() {
        let input = Input::rtsp("rtsp://127.0.0.1:8554/a_sub").unwrap();
        let args = ffmpeg_command("ffmpeg", &input, HwAccel::VideoToolbox).args;
        let hw = args.iter().position(|a| a == "-hwaccel").unwrap();
        let i = args.iter().position(|a| a == "-i").unwrap();
        assert_eq!(args[hw + 1], "videotoolbox");
        assert!(hw < i);
    }

    #[test]
    fn lavfi_reads_in_real_time_without_rtsp_options() {
        let args = ffmpeg_command("ffmpeg", &Input::lavfi("testsrc2"), HwAccel::VideoToolbox).args;
        let joined = args.join(" ");
        assert!(joined.contains("-re -f lavfi -i testsrc2"));
        assert!(!joined.contains("rtsp_transport"));
        assert!(!joined.contains("hwaccel"));
    }

    #[test]
    fn credentials_and_other_schemes_are_refused() {
        assert_eq!(
            Input::rtsp("rtsp://u:p@127.0.0.1:8554/a"),
            Err(ArgsError::CredentialsInUrl)
        );
        assert_eq!(Input::rtsp("http://127.0.0.1/a"), Err(ArgsError::NotRtsp));
        // An '@' after the authority is not user info.
        assert!(Input::rtsp("rtsp://127.0.0.1:8554/a?x=@b").is_ok());
    }

    #[test]
    fn urls_are_redacted_for_logs() {
        assert_eq!(redact_url("rtsp://u:p@h:1/x?y"), "rtsp://***@h:1/x?y");
        assert_eq!(redact_url("rtsp://h:1/x?y=@z"), "rtsp://h:1/x?y=@z");
        assert_eq!(redact_url("-an"), "-an");
        let spec = CommandSpec {
            program: "ffmpeg".into(),
            args: vec!["rtsp://u:secret@h/x".into()],
        };
        assert!(!format!("{spec:?}").contains("secret"));
    }

    #[test]
    fn hwaccel_serde_names() {
        let v: HwAccel = serde_json_like("videotoolbox");
        assert_eq!(v, HwAccel::VideoToolbox);
        assert_eq!(serde_json_like::<HwAccel>("none"), HwAccel::None);
    }

    /// No `serde_json` in this crate: deserialize a unit variant name through serde's value
    /// deserializer.
    fn serde_json_like<T: for<'de> Deserialize<'de>>(name: &str) -> T {
        use serde::de::IntoDeserializer;
        let de: serde::de::value::StrDeserializer<'_, serde::de::value::Error> =
            name.into_deserializer();
        T::deserialize(de).unwrap()
    }
}
