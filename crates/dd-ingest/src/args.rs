//! ffmpeg argument builder for one camera input (no credentials ever reach argv).
//!
//! Each command decodes to one [`OutputSpec`] of packed rgb24 at a constant rate:
//! - the sub stream to 384x384 at 10 fps ([`ffmpeg_command`]); the stretch (bilinear, no
//!   letterbox) is the detector's input contract, so normalised boxes map 1:1 back onto the
//!   16:9 frame;
//! - the main stream to the 1280x720 canvas at 5 fps ([`main_canvas_command`]), which the
//!   daemon cuts into tiles and crops.
//!
//! With `videotoolbox` the main stream stays on the GPU through the scale
//! ([`main_canvas_command`]); the command then carries the software-scale chain as its
//! [`CommandSpec::fallback_args`], which the supervisor switches to once when the GPU chain
//! fails to start (no `scale_vt` in this ffmpeg, or frames that `VideoToolbox` cannot decode).
//!
//! Rate control happens after decode, in the sampler.

use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::frame::{MAIN_CANVAS, OutputSpec, SUB_OUTPUT};

/// RTSP socket I/O timeout in microseconds (ffmpeg 8's rtsp demuxer `-timeout`), the same as
/// the recorder: shorter than a typical Wi-Fi blip, so "Failed reading RTSP data" is logged
/// before go2rtc resumes the upstream session and the supervisor restarts ffmpeg on it.
pub const RTSP_IO_TIMEOUT_US: u64 = 5_000_000;

/// Decoder choice. Software decode of a 640x360 H.264 sub stream costs 2-3 % of one core;
/// `videotoolbox` exists so the soak can compare, and is the main stream's default on macOS (set
/// by the daemon config, not here). `cuda` is NVDEC on Linux with an NVIDIA GPU: decoded frames
/// come back to system memory and take the software scale chain, and ffmpeg decodes in
/// software when the GPU or its driver is missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HwAccel {
    #[default]
    None,
    VideoToolbox,
    Cuda,
}

impl HwAccel {
    /// The `-hwaccel` value, `None` for software decode.
    pub const fn ffmpeg_name(self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::VideoToolbox => Some("videotoolbox"),
            Self::Cuda => Some("cuda"),
        }
    }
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

/// A program and its arguments; the supervisor spawns exactly this and reads frames of
/// `output` from its stdout.
#[derive(Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Geometry and rate of the frames the command writes.
    pub output: OutputSpec,
    /// Arguments of an equivalent command without the GPU scale chain, for the supervisor to
    /// use instead once the primary one fails to start with a filter or hwaccel error. Same
    /// program and output.
    pub fallback_args: Option<Vec<String>>,
}

impl fmt::Debug for CommandSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let args: Vec<String> = self.args.iter().map(|a| redact_url(a)).collect();
        f.debug_struct("CommandSpec")
            .field("program", &self.program)
            .field("args", &args)
            .field("output", &self.output)
            .field(
                "fallback_args",
                &self
                    .fallback_args
                    .as_ref()
                    .map(|a| a.iter().map(|a| redact_url(a)).collect::<Vec<_>>()),
            )
            .finish()
    }
}

/// The video filter: constant rate first (so frames are dropped before the scale), stretched
/// to the output size, packed rgb24.
pub fn video_filter(output: OutputSpec) -> String {
    let OutputSpec {
        width,
        height,
        decode_fps,
    } = output;
    format!("fps={decode_fps},scale={width}:{height}:flags=bilinear,format=rgb24")
}

/// The GPU video filter for frames decoded by `VideoToolbox` into GPU surfaces
/// (`-hwaccel_output_format videotoolbox_vld`): constant rate first, `scale_vt` on the GPU,
/// then only the scaled NV12 frame is downloaded and converted to packed rgb24 on the CPU.
/// Verified with ffmpeg 8.0.1 on Apple Silicon: same 1280x720 rgb24 as [`video_filter`] (mean
/// absolute difference about 1 level per channel on testsrc2).
pub fn video_filter_vt(output: OutputSpec) -> String {
    let OutputSpec {
        width,
        height,
        decode_fps,
    } = output;
    format!("fps={decode_fps},scale_vt=w={width}:h={height},hwdownload,format=nv12,format=rgb24")
}

/// The sub stream command of one camera ([`SUB_OUTPUT`]):
/// `ffmpeg -hide_banner -nostdin -nostats -loglevel warning -rtsp_transport tcp -timeout 5000000
/// -use_wallclock_as_timestamps 1 -i <url> -an -sn -dn
/// -vf fps=10,scale=384:384:flags=bilinear,format=rgb24 -f rawvideo -pix_fmt rgb24 pipe:1`.
pub fn ffmpeg_command(program: impl Into<PathBuf>, input: &Input, hwaccel: HwAccel) -> CommandSpec {
    output_command(program, input, hwaccel, SUB_OUTPUT)
}

/// The main stream command of one camera ([`MAIN_CANVAS`]): as [`ffmpeg_command`] with
/// `-vf fps=5,scale=1280:720:flags=bilinear,format=rgb24`. The input is the go2rtc loopback
/// `<cam>_main?video`, which rides on the recorder's producer (no extra camera session).
///
/// With [`HwAccel::VideoToolbox`] on an RTSP input the frames stay on the GPU until scaled
/// (`-hwaccel videotoolbox -hwaccel_output_format videotoolbox_vld` and [`video_filter_vt`]),
/// so the CPU never touches the 2K frame (task #109); the software-scale command is the
/// fallback.
pub fn main_canvas_command(
    program: impl Into<PathBuf>,
    input: &Input,
    hwaccel: HwAccel,
) -> CommandSpec {
    let mut cmd = output_command(program, input, hwaccel, MAIN_CANVAS);
    if hwaccel == HwAccel::VideoToolbox && matches!(input, Input::Rtsp(_)) {
        let software = cmd.args.clone();
        let mut gpu = Vec::with_capacity(software.len() + 2);
        let mut it = software.iter();
        while let Some(a) = it.next() {
            gpu.push(a.clone());
            if a == "-hwaccel" {
                gpu.extend(it.next().cloned());
                gpu.extend(["-hwaccel_output_format".into(), "videotoolbox_vld".into()]);
            } else if a == "-vf" {
                it.next();
                gpu.push(video_filter_vt(MAIN_CANVAS));
            }
        }
        cmd.args = gpu;
        cmd.fallback_args = Some(software);
    }
    cmd
}

/// The command that decodes `input` to `output`.
pub fn output_command(
    program: impl Into<PathBuf>,
    input: &Input,
    hwaccel: HwAccel,
    output: OutputSpec,
) -> CommandSpec {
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
            // Arrival-time PTS: when go2rtc reopens the source under this session (another
            // consumer wants audio, or a short camera blip), the source PTS jumps by hours and
            // the fps filter would fill the jump with duplicates (task #97). The cameras send no
            // B-frames, so arrival order is presentation order.
            args.extend(["-use_wallclock_as_timestamps".into(), "1".into()]);
            if let Some(name) = hwaccel.ffmpeg_name() {
                args.extend(["-hwaccel".into(), name.into()]);
            }
            args.extend(["-i".into(), url.clone()]);
        }
        Input::Lavfi(graph) => {
            args.extend(["-re", "-f", "lavfi", "-i"].map(String::from));
            args.push(graph.clone());
        }
    }
    args.extend(["-an", "-sn", "-dn", "-vf"].map(String::from));
    args.push(video_filter(output));
    args.extend(["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"].map(String::from));
    CommandSpec {
        program: program.into(),
        args,
        output,
        fallback_args: None,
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
             -use_wallclock_as_timestamps 1 -i rtsp://127.0.0.1:8554/garden_sub?video -an -sn -dn \
             -vf fps=10,scale=384:384:flags=bilinear,format=rgb24 -f rawvideo -pix_fmt rgb24 pipe:1"
        );
    }

    #[test]
    fn main_canvas_args_match_the_design() {
        let input = Input::rtsp("rtsp://127.0.0.1:8554/garden_main?video").unwrap();
        let cmd = main_canvas_command("ffmpeg", &input, HwAccel::VideoToolbox);
        assert_eq!(cmd.output, MAIN_CANVAS);
        assert_eq!(
            cmd.args.join(" "),
            "-hide_banner -nostdin -nostats -loglevel warning -rtsp_transport tcp -timeout 5000000 \
             -use_wallclock_as_timestamps 1 -hwaccel videotoolbox -hwaccel_output_format videotoolbox_vld \
             -i rtsp://127.0.0.1:8554/garden_main?video -an -sn -dn \
             -vf fps=5,scale_vt=w=1280:h=720,hwdownload,format=nv12,format=rgb24 \
             -f rawvideo -pix_fmt rgb24 pipe:1"
        );
        // The fallback is the software-scale chain (VideoToolbox decode to system memory).
        assert_eq!(
            cmd.fallback_args.as_ref().unwrap().join(" "),
            "-hide_banner -nostdin -nostats -loglevel warning -rtsp_transport tcp -timeout 5000000 \
             -use_wallclock_as_timestamps 1 -hwaccel videotoolbox -i rtsp://127.0.0.1:8554/garden_main?video -an -sn -dn \
             -vf fps=5,scale=1280:720:flags=bilinear,format=rgb24 -f rawvideo -pix_fmt rgb24 pipe:1"
        );
        let at = |a: &str| cmd.args.iter().position(|x| x == a).unwrap();
        assert!(at("-hwaccel") < at("-i"));
        assert!(at("-hwaccel_output_format") < at("-i"));
        // An input option: it must precede -i.
        assert_eq!(cmd.args[at("-use_wallclock_as_timestamps") + 1], "1");
        assert!(at("-use_wallclock_as_timestamps") < at("-i"));
        // fps before scale: frames are dropped before the 2K frame is scaled.
        let vf = &cmd.args[at("-vf") + 1];
        assert!(vf.find("fps=5").unwrap() < vf.find("scale_vt=").unwrap());
        // The same refusal as the sub: no credentials in argv.
        assert_eq!(
            Input::rtsp("rtsp://admin:pw@127.0.0.1:8554/garden_main?video"),
            Err(ArgsError::CredentialsInUrl)
        );
        // The sub command carries its own output.
        assert_eq!(
            ffmpeg_command("ffmpeg", &input, HwAccel::None).output,
            SUB_OUTPUT
        );
    }

    #[test]
    fn main_canvas_without_videotoolbox_is_the_software_chain() {
        let input = Input::rtsp("rtsp://127.0.0.1:8554/garden_main?video").unwrap();
        let cmd = main_canvas_command("ffmpeg", &input, HwAccel::None);
        assert_eq!(cmd.fallback_args, None);
        assert_eq!(
            cmd.args.join(" "),
            "-hide_banner -nostdin -nostats -loglevel warning -rtsp_transport tcp -timeout 5000000 \
             -use_wallclock_as_timestamps 1 -i rtsp://127.0.0.1:8554/garden_main?video -an -sn -dn \
             -vf fps=5,scale=1280:720:flags=bilinear,format=rgb24 -f rawvideo -pix_fmt rgb24 pipe:1"
        );
        // lavfi never takes the GPU chain (no hwaccel for a filter source).
        let lavfi = main_canvas_command("ffmpeg", &Input::lavfi("testsrc2"), HwAccel::VideoToolbox);
        assert_eq!(lavfi.fallback_args, None);
        assert!(!lavfi.args.join(" ").contains("scale_vt"));
        // The sub keeps plain VideoToolbox decode with the software scale.
        let sub = ffmpeg_command("ffmpeg", &input, HwAccel::VideoToolbox);
        assert_eq!(sub.fallback_args, None);
        assert!(!sub.args.join(" ").contains("videotoolbox_vld"));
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
        assert!(!joined.contains("use_wallclock_as_timestamps"));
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
            output: SUB_OUTPUT,
            fallback_args: Some(vec!["rtsp://u:secret@h/y".into()]),
        };
        assert!(!format!("{spec:?}").contains("secret"));
    }

    #[test]
    fn hwaccel_serde_names() {
        let v: HwAccel = serde_json_like("videotoolbox");
        assert_eq!(v, HwAccel::VideoToolbox);
        assert_eq!(serde_json_like::<HwAccel>("none"), HwAccel::None);
        assert_eq!(serde_json_like::<HwAccel>("cuda"), HwAccel::Cuda);
    }

    #[test]
    fn cuda_decodes_on_the_gpu_and_scales_in_software() {
        let input = Input::rtsp("rtsp://127.0.0.1:8554/garden_main?video").unwrap();
        for cmd in [
            main_canvas_command("ffmpeg", &input, HwAccel::Cuda),
            ffmpeg_command("ffmpeg", &input, HwAccel::Cuda),
        ] {
            let args = &cmd.args;
            let hw = args.iter().position(|a| a == "-hwaccel").unwrap();
            assert_eq!(args[hw + 1], "cuda");
            assert!(hw < args.iter().position(|a| a == "-i").unwrap());
            // No GPU scale chain, so no fallback: frames come back to system memory.
            assert!(!args.iter().any(|a| a == "-hwaccel_output_format"));
            assert_eq!(cmd.fallback_args, None);
            let vf = args.iter().position(|a| a == "-vf").unwrap();
            assert_eq!(args[vf + 1], video_filter(cmd.output));
        }
        let lavfi = ffmpeg_command("ffmpeg", &Input::lavfi("testsrc2"), HwAccel::Cuda);
        assert!(!lavfi.args.join(" ").contains("hwaccel"));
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
