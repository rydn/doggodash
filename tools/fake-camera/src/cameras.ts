// The two synthetic cameras and the ports the fake camera listens on.
// Shape matches the measured Tapo C530WS: H.264 Main, ~20 fps, a keyframe every 2.5 s,
// G.711 A-law 8 kHz mono audio, a 2880x1620 main stream and a 640x360 sub stream.

import type { AudioScene } from "./audio-scenes.js";
import { type DogWalkLayout, type DogWalkScene, dogWalkLayout } from "./scenes.js";

/** Loopback ports. None of them clash with a production go2rtc (1984/8554/8555) or the dev server. */
export interface FakePorts {
  /** RTSP as the cameras expose it (the fault-injecting proxy in front of go2rtc). */
  rtsp: number;
  /** go2rtc's own RTSP listener; the proxy forwards here and ffmpeg publishes here. */
  go2rtcRtsp: number;
  /** go2rtc API: GET /api/streams lists producers and consumers per stream. */
  go2rtcApi: number;
  /** Fault injection and status API (control.ts). */
  control: number;
  /** ONVIF port of the first camera; camera n listens on onvifBase + n. */
  onvifBase: number;
}

export const DEFAULT_PORTS: FakePorts = {
  rtsp: 18554,
  go2rtcRtsp: 18555,
  go2rtcApi: 11984,
  control: 11985,
  onvifBase: 12020,
};

export const FPS = 20;
/** Keyframe interval in frames: 2.5 s at 20 fps, as measured on the real cameras. */
export const GOP = 50;

export type StreamKind = "main" | "sub";

export interface FakeStream {
  /** go2rtc stream name and RTSP path, e.g. fake-1-main. */
  name: string;
  kind: StreamKind;
  width: number;
  height: number;
  bitrateKbps: number;
}

export interface FakeCameraSpec {
  id: string;
  name: string;
  /** lavfi video source producing the moving test picture. */
  pattern: "testsrc2" | "testsrc";
  /** Sine tone of the audio track, so the two cameras sound different. */
  toneHz: number;
  /** "tone" (default): the sine above. "barks": marker bursts on a schedule (audio-scenes.ts). */
  audio: AudioScene;
  onvifPort: number;
  /** The dog-walk scene (scenes.ts): this photo walks across both streams. Absent: test picture only. */
  dogImage?: string;
  /** The dog's size and resting spot; set together with dogImage. */
  dogLayout?: DogWalkLayout;
  /** The two-dogs scene (two-dogs.ts): this photo, twice. Never set together with dogImage. */
  twoDogs?: { image: string; irAtUnixS?: number };
  main: FakeStream;
  sub: FakeStream;
}

/** A dog-walk scene (scenes.ts) with this photo (fixtures.ts). */
export interface DogWalkOptions {
  image: string;
  /** Cameras that show it (default: fake-1 only). */
  cameras?: string[];
  /** "dog-walk" (default) or "dog-walk-small". */
  scene?: DogWalkScene;
  /** The dog's height as a fraction of the frame height (default: the scene's). */
  heightFraction?: number;
}

/** The two-dogs scene (two-dogs.ts) with this photo (fixtures.ts). */
export interface TwoDogsOptions {
  image: string;
  /** Cameras that show it (default: fake-1 only). */
  cameras?: string[];
  /** The picture turns greyscale (IR mode) this many seconds after the cameras are built. */
  irAfterS?: number;
}

export interface CameraOptions {
  /** 1280x720 main streams instead of 2880x1620, to save CPU. */
  light?: boolean;
  ports?: FakePorts;
  /** The dog-walk scene on `dogWalk.cameras` (default: fake-1 only). */
  dogWalk?: DogWalkOptions;
  /** The two-dogs scene on `twoDogs.cameras` (default: fake-1 only); wins over `dogWalk`. */
  twoDogs?: TwoDogsOptions;
  /** Audio scene of every camera (default "tone"). */
  audio?: AudioScene;
  /** Unix ms the `twoDogs.irAfterS` delay counts from (default: now). */
  nowMs?: number;
}

export function fakeCameras(options: CameraOptions = {}): FakeCameraSpec[] {
  const ports = options.ports ?? DEFAULT_PORTS;
  const [mainW, mainH] = options.light ? [1280, 720] : [2880, 1620];
  const defs = [
    { id: "fake-1", name: "Fake 1", pattern: "testsrc2", toneHz: 440 },
    { id: "fake-2", name: "Fake 2", pattern: "testsrc", toneHz: 660 },
  ] as const;
  const dogCameras = options.dogWalk?.cameras ?? ["fake-1"];
  // Validates the scene name and height up front (throws), even for a camera list without a match.
  const dogLayout = options.dogWalk ? dogWalkLayout(options.dogWalk) : undefined;
  const twoDogs = options.twoDogs;
  const twoCameras = twoDogs?.cameras ?? ["fake-1"];
  if (
    twoDogs?.irAfterS !== undefined &&
    !(twoDogs.irAfterS >= 0 && Number.isFinite(twoDogs.irAfterS))
  ) {
    throw new Error(`irAfterS must be a number of seconds >= 0, got ${twoDogs.irAfterS}`);
  }
  const irAtUnixS =
    twoDogs?.irAfterS === undefined
      ? undefined
      : (options.nowMs ?? Date.now()) / 1000 + twoDogs.irAfterS;
  return defs.map((d, i) => ({
    ...d,
    audio: options.audio ?? "tone",
    onvifPort: ports.onvifBase + i,
    ...(twoDogs && twoCameras.includes(d.id)
      ? {
          twoDogs: {
            image: twoDogs.image,
            ...(irAtUnixS === undefined ? {} : { irAtUnixS }),
          },
        }
      : options.dogWalk && dogLayout && dogCameras.includes(d.id)
        ? { dogImage: options.dogWalk.image, dogLayout }
        : {}),
    main: {
      name: `${d.id}-main`,
      kind: "main",
      width: mainW,
      height: mainH,
      bitrateKbps: 1500,
    },
    sub: { name: `${d.id}-sub`, kind: "sub", width: 640, height: 360, bitrateKbps: 90 },
  }));
}

/** Camera id for an RTSP path / go2rtc stream name, or undefined when it is not ours. */
export function cameraOfStream(cameras: FakeCameraSpec[], stream: string): string | undefined {
  return cameras.find((c) => c.main.name === stream || c.sub.name === stream)?.id;
}

/** "main" or "sub" for an RTSP path / go2rtc stream name, or undefined when it is not ours. */
export function streamKindOf(cameras: FakeCameraSpec[], stream: string): StreamKind | undefined {
  for (const c of cameras) {
    if (c.main.name === stream) return "main";
    if (c.sub.name === stream) return "sub";
  }
  return undefined;
}

/** The go2rtc stream name of a camera's main or sub stream, or undefined for an unknown camera. */
export function streamName(
  cameras: FakeCameraSpec[],
  camera: string,
  kind: StreamKind,
): string | undefined {
  const spec = cameras.find((c) => c.id === camera);
  return spec ? spec[kind].name : undefined;
}
