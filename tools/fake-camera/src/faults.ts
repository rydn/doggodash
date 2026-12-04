// Timed faults per fake camera, or per stream of a camera. The RTSP proxy and the ONVIF servers
// read the active set:
// - drop:   the camera falls off the network. Open RTSP sessions are cut, new connections are
//           closed without a reply and ONVIF requests get their socket closed.
// - refuse: new RTSP sessions get 503 (like a camera at its session limit); open ones go on.
// - freeze: open RTSP sessions stay connected and answer keep-alives, but no media flows, so a
//           recorder's output stops growing (watchdog case). New sessions are admitted, frozen too.
// A fault with a `stream` hits only that stream's RTSP sessions (a main stream that fails while
// the sub stream keeps working: the recorder's degraded mode); ONVIF stays up.

export const FAULT_KINDS = ["drop", "freeze", "refuse"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export const FAULT_STREAMS = ["main", "sub"] as const;
export type FaultStream = (typeof FAULT_STREAMS)[number];

export interface Fault {
  camera: string;
  kind: FaultKind;
  /** Only this stream of the camera; absent: the whole camera. */
  stream?: FaultStream;
  startedAt: string;
  endsAt: string;
}

export interface FaultRequest {
  camera: string;
  kind: FaultKind;
  seconds: number;
  /** Only this stream of the camera; absent: the whole camera. */
  stream?: FaultStream;
}

export const MAX_FAULT_SECONDS = 3600;

export interface FaultControllerOptions {
  cameras: readonly string[];
  now?: () => number;
  /** Called when a fault starts or ends; `stream` is set for a fault on one stream. */
  onChange?: (camera: string, kind: FaultKind, active: boolean, stream?: FaultStream) => void;
}

interface Entry {
  startedAt: number;
  endsAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/** Validates an untrusted fault request; returns an error message or the request. */
export function parseFaultRequest(
  body: unknown,
  cameras: readonly string[],
): FaultRequest | string {
  if (typeof body !== "object" || body === null) return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  const camera = b["camera"];
  const kind = b["kind"];
  const seconds = b["seconds"];
  const stream = b["stream"];
  if (typeof camera !== "string" || !cameras.includes(camera)) {
    return `camera must be one of ${cameras.join(", ")}`;
  }
  if (typeof kind !== "string" || !(FAULT_KINDS as readonly string[]).includes(kind)) {
    return `kind must be one of ${FAULT_KINDS.join(", ")}`;
  }
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "seconds must be a positive number";
  }
  if (seconds > MAX_FAULT_SECONDS) return `seconds must be at most ${MAX_FAULT_SECONDS}`;
  if (
    stream !== undefined &&
    (typeof stream !== "string" || !(FAULT_STREAMS as readonly string[]).includes(stream))
  ) {
    return `stream must be one of ${FAULT_STREAMS.join(", ")} (or absent for the whole camera)`;
  }
  return {
    camera,
    kind: kind as FaultKind,
    seconds,
    ...(stream === undefined ? {} : { stream: stream as FaultStream }),
  };
}

function keyOf(camera: string, kind: FaultKind, stream?: FaultStream): string {
  return stream === undefined ? `${camera}/${kind}` : `${camera}/${kind}/${stream}`;
}

function parseKey(key: string): { camera: string; kind: FaultKind; stream?: FaultStream } {
  const [camera = "", kind, stream] = key.split("/") as [string, FaultKind, FaultStream?];
  return stream === undefined ? { camera, kind } : { camera, kind, stream };
}

export class FaultController {
  private readonly faults = new Map<string, Entry>();
  private readonly opts: FaultControllerOptions;
  private readonly now: () => number;

  constructor(opts: FaultControllerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  get cameras(): readonly string[] {
    return this.opts.cameras;
  }

  /** Starts (or extends/shortens) a fault; it ends by itself after `seconds`. */
  inject(req: FaultRequest): Fault {
    if (!this.opts.cameras.includes(req.camera)) throw new Error("unknown camera");
    const key = keyOf(req.camera, req.kind, req.stream);
    const previous = this.faults.get(key);
    if (previous) clearTimeout(previous.timer);
    const startedAt = previous?.startedAt ?? this.now();
    const endsAt = this.now() + req.seconds * 1000;
    const timer = setTimeout(() => this.end(key), req.seconds * 1000);
    timer.unref?.();
    this.faults.set(key, { startedAt, endsAt, timer });
    if (!previous) this.opts.onChange?.(req.camera, req.kind, true, req.stream);
    return this.describe(key, { startedAt, endsAt });
  }

  /**
   * Ends faults now: all, one camera's, one kind of one camera, or (with `stream`) only the
   * faults on that stream. Without `stream`, a camera's per-stream faults end too.
   */
  clear(camera?: string, kind?: FaultKind, stream?: FaultStream): number {
    let n = 0;
    for (const key of [...this.faults.keys()]) {
      const f = parseKey(key);
      if (camera !== undefined && f.camera !== camera) continue;
      if (kind !== undefined && f.kind !== kind) continue;
      if (stream !== undefined && f.stream !== stream) continue;
      this.end(key);
      n++;
    }
    return n;
  }

  /**
   * True while the fault hits `stream` of the camera: a whole-camera fault, or one on that
   * stream. Without `stream`, only a whole-camera fault counts (ONVIF, the camera itself).
   */
  isActive(camera: string, kind: FaultKind, stream?: FaultStream): boolean {
    if (this.live(keyOf(camera, kind))) return true;
    return stream !== undefined && this.live(keyOf(camera, kind, stream));
  }

  active(camera?: string): Fault[] {
    const out: Fault[] = [];
    for (const [key, e] of this.faults) {
      if (e.endsAt <= this.now()) continue;
      if (camera === undefined || parseKey(key).camera === camera) out.push(this.describe(key, e));
    }
    return out;
  }

  private live(key: string): boolean {
    const e = this.faults.get(key);
    return e !== undefined && e.endsAt > this.now();
  }

  private end(key: string): void {
    const e = this.faults.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    this.faults.delete(key);
    const { camera, kind, stream } = parseKey(key);
    this.opts.onChange?.(camera, kind, false, stream);
  }

  private describe(key: string, e: { startedAt: number; endsAt: number }): Fault {
    const { camera, kind, stream } = parseKey(key);
    return {
      camera,
      kind,
      ...(stream === undefined ? {} : { stream }),
      startedAt: new Date(e.startedAt).toISOString(),
      endsAt: new Date(e.endsAt).toISOString(),
    };
  }
}
