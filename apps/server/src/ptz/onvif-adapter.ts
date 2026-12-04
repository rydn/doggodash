// PTZ over ONVIF (onvif 1.1.1, promise API) for the Tapo C530WS. What works on the real cameras
// (phase 0): ContinuousMove, Stop, GotoPreset, Get/Set/RemovePreset and GetStatus positions.
// GetStatus MoveStatus is always UNKNOWN, so movement is detected by polling getPosition() (see
// camera.ts). Onvif.timeShift is bogus on this firmware and is never used.

import { Onvif, OnvifSoapFaultError } from "onvif";
import {
  type PtzAdapter,
  type PtzPosition,
  type PtzPresetInfo,
  PtzUnsupportedError,
  type PtzVector,
} from "./adapter.js";

export interface OnvifPtzOptions {
  host: string;
  port: number;
  /** The Tapo "Camera Account" (same as RTSP). */
  username: string;
  password: string;
  /** Per call, connect included (default 5 s). */
  timeoutMs?: number;
}

interface VectorLike {
  panTilt?: { x: number; y: number };
  zoom?: { x: number };
}

function toPosition(v: VectorLike | undefined): PtzPosition | undefined {
  const pt = v?.panTilt;
  if (!pt || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) return undefined;
  const zoom = Number(v?.zoom?.x);
  return { pan: Number(pt.x), tilt: Number(pt.y), zoom: Number.isFinite(zoom) ? zoom : 0 };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lazy connect (single flight), each call bounded by `timeoutMs`, and a fresh connection after
 * any transport error. SOAP faults (e.g. an unknown preset) keep the connection.
 */
export class OnvifPtzAdapter implements PtzAdapter {
  readonly #options: OnvifPtzOptions;
  readonly #timeoutMs: number;
  #device: Onvif | null = null;
  #profileToken: string | null = null;
  #connecting: Promise<void> | null = null;
  /** Bumped by close(), so a connect that finishes afterwards is thrown away. */
  #generation = 0;

  constructor(options: OnvifPtzOptions) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? 5000;
  }

  connect(): Promise<void> {
    if (this.#device && this.#profileToken) return Promise.resolve();
    this.#connecting ??= this.#connect().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async #connect(): Promise<void> {
    const generation = this.#generation;
    const device = new Onvif({
      hostname: this.#options.host,
      port: this.#options.port,
      username: this.#options.username,
      password: this.#options.password,
      timeout: this.#timeoutMs,
    });
    try {
      await withTimeout(device.connect(), this.#timeoutMs * 2, "ONVIF connect");
      // The profile that carries the PTZ configuration (mainStream on the C530WS).
      const profile = device.profiles.find((p) => p.PTZConfiguration);
      if (!profile) throw new PtzUnsupportedError("no ONVIF profile with a PTZ configuration");
      if (generation !== this.#generation) throw new Error("ONVIF adapter closed");
      this.#device = device;
      this.#profileToken = profile.token;
    } catch (err) {
      await device.close().catch(() => {});
      throw err;
    }
  }

  async #call<T>(what: string, fn: (device: Onvif, profileToken: string) => Promise<T>) {
    await this.connect();
    const device = this.#device;
    const profileToken = this.#profileToken;
    if (!device || !profileToken) throw new Error("ONVIF not connected");
    try {
      return await withTimeout(fn(device, profileToken), this.#timeoutMs, what);
    } catch (err) {
      if (!(err instanceof OnvifSoapFaultError)) await this.#reset(device);
      throw err;
    }
  }

  async #reset(device: Onvif): Promise<void> {
    if (this.#device !== device) return;
    this.#device = null;
    this.#profileToken = null;
    await device.close().catch(() => {});
  }

  async continuousMove(v: PtzVector): Promise<void> {
    await this.#call("ContinuousMove", (d, profileToken) =>
      d.ptz.continuousMove({
        profileToken,
        velocity:
          v.zoom === undefined ? { x: v.pan, y: v.tilt } : { x: v.pan, y: v.tilt, zoom: v.zoom },
      }),
    );
  }

  async stop(): Promise<void> {
    await this.#call("Stop", (d, profileToken) =>
      d.ptz.stop({ profileToken, panTilt: true, zoom: true }),
    );
  }

  async gotoPreset(token: string): Promise<void> {
    await this.#call("GotoPreset", (d, profileToken) =>
      d.ptz.gotoPreset({ profileToken, presetToken: token }),
    );
  }

  async setPreset(name: string, token?: string): Promise<string> {
    const result = await this.#call("SetPreset", (d, profileToken) =>
      d.ptz.setPreset(
        token === undefined
          ? { profileToken, presetName: name }
          : { profileToken, presetName: name, presetToken: token },
      ),
    );
    return String(result);
  }

  async removePreset(token: string): Promise<void> {
    await this.#call("RemovePreset", (d, profileToken) =>
      d.ptz.removePreset({ profileToken, presetToken: token }),
    );
  }

  async getPresets(): Promise<PtzPresetInfo[]> {
    const presets = await this.#call("GetPresets", (d, profileToken) =>
      d.ptz.getPresets({ profileToken }),
    );
    const out: PtzPresetInfo[] = [];
    for (const p of presets) {
      if (p.token === undefined) continue;
      const position = toPosition(p.PTZPosition as VectorLike | undefined);
      const info: PtzPresetInfo = { token: String(p.token), name: String(p.name ?? p.token) };
      if (position) info.position = position;
      out.push(info);
    }
    return out;
  }

  async getPosition(): Promise<PtzPosition> {
    const status = await this.#call("GetStatus", (d, profileToken) =>
      d.ptz.getStatus({ profileToken }),
    );
    const position = toPosition(status.position as VectorLike | undefined);
    if (!position) throw new Error("GetStatus returned no position");
    return position;
  }

  /** Drops the connection; a later call connects again. A connect in flight is discarded. */
  async close(): Promise<void> {
    this.#generation++;
    const device = this.#device;
    this.#device = null;
    this.#profileToken = null;
    await device?.close().catch(() => {});
  }
}
