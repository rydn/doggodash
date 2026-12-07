// <video> bound to a PlaybackSource. The page asks for seeks with a {ms, seq} request (seq makes
// a repeated seek to the same time count) and hears back the wall time being played.
import type { TimelineSegment } from "@doggodash/shared/api";
import { useEffect, useRef, useState } from "react";
import { PlayerControls } from "./PlayerControls.js";
import { PlaybackSource, type PlaybackStatus } from "./playback-source.js";
import styles from "./Timeline.module.css";
import type { Span } from "./timeline-math.js";

export interface SeekRequest {
  ms: number;
  seq: number;
}

export interface PlaybackPlayerProps {
  cameraId: string;
  segments: readonly TimelineSegment[];
  bounds: Span;
  seek: SeekRequest | null;
  rate: number;
  paused: boolean;
  onTime(wallMs: number): void;
  onStatus(status: PlaybackStatus): void;
  onEnded(wallMs: number): void;
  /** Sound off. Default false. */
  muted?: boolean;
  /** 0..1. Default 1. */
  volume?: number;
  onMutedChange?(muted: boolean): void;
  onVolumeChange?(volume: number): void;
  /** Overlay PlayerControls on the video. Default false (bare video). */
  controls?: boolean;
  /** For the controls: the wall time on the clock. */
  wallMs?: number | null;
  onTogglePause?(): void;
  /** For the controls: jump by deltaMs from the current time. */
  onStep?(deltaMs: number): void;
  /** For the controls' speed menu (omit to leave it out). */
  onRateChange?(rate: number): void;
  rates?: readonly number[];
}

export function PlaybackPlayer(props: PlaybackPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState<PlaybackStatus["kind"]>("idle");
  /** Unmuted autoplay was refused; playing muted until the user taps for sound. */
  const [policyMuted, setPolicyMuted] = useState(false);
  const sourceRef = useRef<PlaybackSource | null>(null);
  // Latest props for the source's callbacks and for seeks (segments refresh every minute).
  const latest = useRef(props);
  latest.current = props;

  const { cameraId, seek, rate, paused, muted = false, volume = 1, controls = false } = props;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const source = new PlaybackSource(video, cameraId, {
      time: (ms) => latest.current.onTime(ms),
      status: (s) => {
        setKind(s.kind);
        latest.current.onStatus(s);
      },
      ended: (ms) => latest.current.onEnded(ms),
      // Only the overlay controls can offer "Tap for sound"; without them stay paused instead.
      ...(latest.current.controls ? { mutedByPolicy: () => setPolicyMuted(true) } : {}),
    });
    sourceRef.current = source;
    return () => {
      source.destroy();
      sourceRef.current = null;
    };
  }, [cameraId]);

  // Before the seek effect, so the first play() already has the right muted state.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = muted || policyMuted;
    video.volume = Math.min(1, Math.max(0, volume));
  }, [muted, policyMuted, volume]);

  useEffect(() => {
    if (!seek) return;
    const { segments, bounds } = latest.current;
    void sourceRef.current?.seek(seek.ms, segments, bounds);
  }, [seek]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video?.currentSrc) return;
    if (paused) video.pause();
    else void video.play().catch(() => undefined);
  }, [paused]);

  if (!controls) {
    return <video ref={videoRef} className={styles["video"]} playsInline muted={false} />;
  }

  /** In the tap's own handler, so the browser counts it as the gesture that allows sound. */
  const unmutePolicy = () => {
    const video = videoRef.current;
    setPolicyMuted(false);
    props.onMutedChange?.(false);
    if (!video) return;
    video.muted = false;
    if (video.paused && video.currentSrc) void video.play().catch(() => undefined);
  };

  return (
    <div ref={stageRef} className={styles["stage"]}>
      <video ref={videoRef} className={styles["video"]} playsInline muted={false} />
      <PlayerControls
        stage={() => stageRef.current}
        video={() => videoRef.current}
        disabled={seek === null}
        paused={paused}
        loading={kind === "loading"}
        wallMs={props.wallMs ?? null}
        onTogglePause={() => props.onTogglePause?.()}
        onStep={(d) => props.onStep?.(d)}
        muted={muted || policyMuted}
        onMutedChange={(m) => {
          if (!m && policyMuted) unmutePolicy();
          else props.onMutedChange?.(m);
        }}
        volume={volume}
        onVolumeChange={(v) => props.onVolumeChange?.(v)}
        mutedByPolicy={policyMuted}
        onUnmutePolicy={unmutePolicy}
        rate={rate}
        rates={props.rates ?? []}
        {...(props.onRateChange ? { onRateChange: props.onRateChange } : {})}
      />
    </div>
  );
}
