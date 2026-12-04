// <video> bound to a PlaybackSource. The page asks for seeks with a {ms, seq} request (seq makes
// a repeated seek to the same time count) and hears back the wall time being played.
import type { TimelineSegment } from "@doggodash/shared/api";
import { useEffect, useRef } from "react";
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
}

export function PlaybackPlayer(props: PlaybackPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const sourceRef = useRef<PlaybackSource | null>(null);
  // Latest props for the source's callbacks and for seeks (segments refresh every minute).
  const latest = useRef(props);
  latest.current = props;

  const { cameraId, seek, rate, paused } = props;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const source = new PlaybackSource(video, cameraId, {
      time: (ms) => latest.current.onTime(ms),
      status: (s) => latest.current.onStatus(s),
      ended: (ms) => latest.current.onEnded(ms),
    });
    sourceRef.current = source;
    return () => {
      source.destroy();
      sourceRef.current = null;
    };
  }, [cameraId]);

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

  return <video ref={videoRef} className={styles["video"]} playsInline muted={false} />;
}
