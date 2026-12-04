// Types for the vendored go2rtc VideoRTC element (video-rtc.js). Only what the app uses.

export interface VideoRtcMessage {
  type: string;
  value?: string;
}

export declare class VideoRTC extends HTMLElement {
  DISCONNECT_TIMEOUT: number;
  RECONNECT_TIMEOUT: number;
  /** Comma separated: webrtc, webrtc/tcp, mse, hls, mp4, mjpeg. */
  mode: string;
  /** Comma separated: video, audio, microphone. */
  media: string;
  background: boolean;
  visibilityThreshold: number;
  visibilityCheck: boolean;
  pcConfig: RTCConfiguration & { sdpSemantics?: string };
  wsState: number;
  pcState: number;
  video: HTMLVideoElement | null;
  ws: WebSocket | null;
  wsURL: string;
  pc: RTCPeerConnection | null;
  mseCodecs: string;
  disconnectTID: ReturnType<typeof setTimeout> | 0;
  reconnectTID: ReturnType<typeof setTimeout> | 0;
  onmessage: Record<string, (msg: VideoRtcMessage) => void> | null;

  /** WebSocket URL; a path starting with "/" is resolved against location.origin. */
  set src(value: string | URL);

  play(): void;
  send(value: unknown): void;
  connectedCallback(): void;
  disconnectedCallback(): void;
  oninit(): void;
  /** True when a connection was started. */
  onconnect(): boolean;
  ondisconnect(): void;
  /** The modes started (mse, webrtc, ...). */
  onopen(): string[];
  /** True when a reconnect was scheduled. */
  onclose(): boolean;
  onwebrtc(): void;
  onpcvideo(video2: HTMLVideoElement): void;
}
