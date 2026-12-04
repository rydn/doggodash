// Timed faults per fake camera. The RTSP proxy and the ONVIF servers read the active set:
// - drop:   the camera falls off the network. Open RTSP sessions are cut, new connections are
//           closed without a reply and ONVIF requests get their socket closed.
// - refuse: new RTSP sessions get 503 (like a camera at its session limit); open ones go on.
// - freeze: open RTSP sessions stay connected and answer keep-alives, but no media flows, so a
//           recorder's output stops growing (watchdog case). New sessions are admitted, frozen too.

export const FAULT_KINDS = ["drop", "freeze", "refuse"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export interface Fault {
  camera: string;
  kind: FaultKind;
  startedAt: string;
  endsAt: string;
}

export interface FaultRequest {
  camera: string;
  kind: FaultKind;
  seconds: number;
}

export const MAX_FAULT_SECONDS = 3600;

export interface FaultControllerOptions {
  cameras: readonly string[];
  now?: () => number;
  /** Called when a fault starts or ends. */
  onChange?: (camera: string, kind: FaultKind, active: boolean) => void;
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
  return { camera, kind: kind as FaultKind, seconds };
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
    const key = `${req.camera}/${req.kind}`;
    const previous = this.faults.get(key);
    if (previous) clearTimeout(previous.timer);
    const startedAt = previous?.startedAt ?? this.now();
    const endsAt = this.now() + req.seconds * 1000;
    const timer = setTimeout(() => this.end(req.camera, req.kind), req.seconds * 1000);
    timer.unref?.();
    this.faults.set(key, { startedAt, endsAt, timer });
    if (!previous) this.opts.onChange?.(req.camera, req.kind, true);
    return this.describe(req.camera, req.kind, { startedAt, endsAt });
  }

  /** Ends faults now: all, one camera's, or one kind of one camera. */
  clear(camera?: string, kind?: FaultKind): number {
    let n = 0;
    for (const key of [...this.faults.keys()]) {
      const [c, k] = key.split("/") as [string, FaultKind];
      if ((camera === undefined || c === camera) && (kind === undefined || k === kind)) {
        this.end(c, k);
        n++;
      }
    }
    return n;
  }

  isActive(camera: string, kind: FaultKind): boolean {
    const e = this.faults.get(`${camera}/${kind}`);
    return e !== undefined && e.endsAt > this.now();
  }

  active(camera?: string): Fault[] {
    const out: Fault[] = [];
    for (const [key, e] of this.faults) {
      const [c, k] = key.split("/") as [string, FaultKind];
      if (e.endsAt <= this.now()) continue;
      if (camera === undefined || c === camera) out.push(this.describe(c, k, e));
    }
    return out;
  }

  private end(camera: string, kind: FaultKind): void {
    const key = `${camera}/${kind}`;
    const e = this.faults.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    this.faults.delete(key);
    this.opts.onChange?.(camera, kind, false);
  }

  private describe(
    camera: string,
    kind: FaultKind,
    e: { startedAt: number; endsAt: number },
  ): Fault {
    return {
      camera,
      kind,
      startedAt: new Date(e.startedAt).toISOString(),
      endsAt: new Date(e.endsAt).toISOString(),
    };
  }
}
