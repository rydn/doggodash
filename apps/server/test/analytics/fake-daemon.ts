// A stand-in for dd-daemon (P6 lands later) that speaks the P5 protocol of
// @doggodash/shared/daemon: GET /v1/health and GET /v1/ws on 127.0.0.1 behind the bearer token
// (401), any Origin refused (403), Host checked; one client at a time (a new connection replaces
// the old one); hello first on every connection, then a replay of every spooled envelope Node has
// not acked, then live messages. Every frame it sends is a JSON array of envelopes checked with
// daemonFrameSchema (seq only on spooled bodies); every Node message is parsed with
// nodeMessageSchema. fakeDaemonSpawn() plugs it into the ProcessSupervisor's spawn seam.
// Protocol v5: `behaviour.score` is answered with `behaviour.result` (no_head without a
// behaviourHead, otherwise scored by `behaviourScorer`); motion() builds a `motion` body.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import {
  type AudioHealth,
  type AudioModelInfo,
  type AudioState,
  type BarkEnd,
  type BarkKind,
  type BehaviourHeadInfo,
  type BehaviourResult,
  type BehaviourWindow,
  type BodyPose,
  type CameraState,
  type DaemonEnvelope,
  type DaemonMessage,
  daemonFrameSchema,
  type EmbedHealth,
  type EmbedModelInfo,
  type EpStatus,
  type Hello,
  isSpooled,
  type MainHealth,
  type ModelInfo,
  type NodeMessage,
  nodeMessageSchema,
  POSE_KEYPOINTS,
  PROTOCOL_VERSION,
  type Sample,
  type TrackClass,
  type ZoneEvent,
} from "@doggodash/shared/daemon";
import { WebSocket, WebSocketServer } from "ws";
import type { SpawnFn } from "../../src/supervisor/supervisor.js";

export interface FakeDaemonOptions {
  /** Expected bearer token (null: refuse everyone until boot() sets one). */
  token?: string | null;
  protocolVersion?: number;
  cameras?: readonly { cameraId: string; state: CameraState }[];
  ep?: EpStatus;
  /** Reply `paused` this long after a pause (null: never reply). */
  pauseReplyMs?: number | null;
  /** Answer pings (default true). */
  autoPong?: boolean;
  /** The hello's audio tagger (default null). */
  audioModel?: AudioModelInfo | null;
  /** The hello's embedder (default null: no embedder block). */
  embedModel?: EmbedModelInfo | null;
  /** The hello's pose model (default null). */
  poseModel?: ModelInfo | null;
  /** The hello's behaviour head (default null: `behaviour.score` is answered no_head). */
  behaviourHead?: BehaviourHeadInfo | null;
}

/** Scores of one window in the head's class order, or null when it cannot be scored. */
export type BehaviourScorer = (window: BehaviourWindow, head: BehaviourHeadInfo) => number[] | null;

/** The default scorer: every class equally likely. */
export const uniformScorer: BehaviourScorer = (_window, head) =>
  head.classes.map(() => 1 / head.classes.length);

type NodeMessageOf<T extends NodeMessage["type"]> = Extract<NodeMessage, { type: T }>;

/** Poll `check` until it returns something (not undefined/null/false). */
export async function waitFor<T>(
  check: () => T | undefined | null | false,
  timeoutMs = 3000,
  what = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class FakeDaemon {
  readonly server: Server;
  readonly wss: WebSocketServer;
  port = 0;
  token: string | null;
  protocolVersion: number;
  cameras: { cameraId: string; state: CameraState }[];
  ep: EpStatus;
  pauseReplyMs: number | null;
  /** The hello's audio tagger (null: audio off or not loaded). */
  audioModel: AudioModelInfo | null;
  /** The hello's embedder (null: no embedder block or it failed to load). */
  embedModel: EmbedModelInfo | null;
  /** The hello's pose model (null: none or it failed to load). */
  poseModel: ModelInfo | null;
  /** The hello's behaviour head (null: `behaviour.score` is answered no_head). */
  behaviourHead: BehaviourHeadInfo | null;
  /** Scores `behaviour.score` windows while a behaviourHead is set. */
  behaviourScorer: BehaviourScorer = uniformScorer;
  /** false: `behaviour.score` gets no reply (a stuck daemon). */
  answerBehaviour = true;
  bootId: string = randomUUID();
  /** false: like a dead process, every connection is reset. */
  running = true;
  /** Called by stopProcess() before the socket goes (e.g. send "shutdown" track ends). */
  onShutdown: (() => void) | null = null;
  /** false: a broken daemon that sends neither hello nor replay on connect. */
  sendHello = true;
  readonly received: NodeMessage[] = [];
  invalidFromNode = 0;
  readonly refused: { path: string; status: number }[] = [];
  /** Request headers of every accepted WebSocket. */
  readonly upgrades: IncomingHttpHeaders[] = [];
  /** Authorised GET /v1/health requests. */
  healthHits = 0;
  ackedSeq = 0;
  #seq = 0;
  #spool: DaemonEnvelope[] = [];
  #socket: WebSocket | null = null;

  private constructor(options: FakeDaemonOptions) {
    this.token = options.token ?? null;
    this.protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
    this.cameras = (options.cameras ?? []).map((c) => ({ ...c }));
    this.ep = options.ep ?? { active: "cpu", coreml: "off", cuda: "off", error: null };
    this.pauseReplyMs = options.pauseReplyMs === undefined ? 0 : options.pauseReplyMs;
    this.audioModel = options.audioModel ?? null;
    this.embedModel = options.embedModel ?? null;
    this.poseModel = options.poseModel ?? null;
    this.behaviourHead = options.behaviourHead ?? null;
    this.wss = new WebSocketServer({ noServer: true, autoPong: options.autoPong ?? true });
    this.server = createServer((req, res) => {
      if (!this.running) {
        req.socket.destroy();
        return;
      }
      const refusal = this.#check(req);
      if (refusal !== null) {
        this.refused.push({ path: req.url ?? "", status: refusal });
        res.writeHead(refusal).end();
        return;
      }
      if (req.method === "GET" && req.url === "/v1/health") {
        this.healthHits++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bootId: this.bootId }));
        return;
      }
      res.writeHead(404).end();
    });
    this.server.on("upgrade", (req, socket, head) => {
      if (!this.running) {
        socket.destroy();
        return;
      }
      const refusal = this.#check(req) ?? (req.url === "/v1/ws" ? null : 404);
      if (refusal !== null) {
        this.refused.push({ path: req.url ?? "", status: refusal });
        socket.end(`HTTP/1.1 ${refusal} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.#onConnection(ws, req));
    });
  }

  static async start(options: FakeDaemonOptions = {}): Promise<FakeDaemon> {
    const daemon = new FakeDaemon(options);
    await new Promise<void>((resolve) => daemon.server.listen(0, "127.0.0.1", resolve));
    daemon.port = (daemon.server.address() as AddressInfo).port;
    return daemon;
  }

  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  /** Spooled envelopes not acked yet. */
  get unacked(): readonly DaemonEnvelope[] {
    return this.#spool;
  }

  messages<T extends NodeMessage["type"]>(type: T): NodeMessageOf<T>[] {
    return this.received.filter((m): m is NodeMessageOf<T> => m.type === type);
  }

  /** A new daemon process: new bootId, same spool (it is on disk). */
  boot(token: string | null = this.token): void {
    this.#socket?.terminate();
    this.#socket = null;
    this.bootId = randomUUID();
    this.token = token;
    this.running = true;
  }

  /** The process exits (SIGTERM or crash): onShutdown, then the socket goes. */
  stopProcess(): void {
    this.onShutdown?.();
    this.running = false;
    this.#socket?.terminate();
    this.#socket = null;
  }

  /** Close the WebSocket from the daemon's side (the process keeps running). */
  disconnect(code = 1001): void {
    this.#socket?.close(code, "fake daemon closed it");
  }

  hello(): Hello {
    return {
      protocolVersion: this.protocolVersion,
      daemonVersion: "0.0.0-fake",
      bootId: this.bootId,
      model: { name: "rfdetr-n", sha256: "a".repeat(64), input: { width: 384, height: 384 } },
      ep: { ...this.ep },
      cameras: this.cameras.map((c) => ({ ...c })),
      audioModel: this.audioModel ? { ...this.audioModel } : null,
      embedModel: this.embedModel
        ? {
            ...this.embedModel,
            postureHead: this.embedModel.postureHead ? { ...this.embedModel.postureHead } : null,
          }
        : null,
      poseModel: this.poseModel ? { ...this.poseModel, input: { ...this.poseModel.input } } : null,
      behaviourHead: this.behaviourHead
        ? { ...this.behaviourHead, classes: [...this.behaviourHead.classes] }
        : null,
    };
  }

  /** The `behaviour.result` this daemon answers a `behaviour.score` with. */
  behaviourResult(requestId: string, windows: readonly BehaviourWindow[]): BehaviourResult {
    const head = this.behaviourHead;
    if (head === null) {
      return {
        requestId,
        status: "no_head",
        reason: "no behaviour head loaded",
        headSha256: null,
        results: [],
      };
    }
    return {
      requestId,
      status: "ok",
      reason: null,
      headSha256: head.sha256,
      results: windows.map((w) => ({
        windowId: w.windowId,
        scores: this.behaviourScorer(w, head),
      })),
    };
  }

  /** Wrap bodies in envelopes (spooled ones get the next seq and go to the spool) and send them
   * as one frame when connected. */
  send(...bodies: DaemonMessage[]): DaemonEnvelope[] {
    const envelopes = bodies.map((body) => this.#envelope(body));
    for (const envelope of envelopes) if (envelope.seq !== null) this.#spool.push(envelope);
    const ws = this.#socket;
    if (ws && ws.readyState === WebSocket.OPEN) this.#sendFrame(ws, envelopes);
    return envelopes;
  }

  /** Send these exact envelopes again (a duplicate delivery). */
  resend(envelopes: readonly DaemonEnvelope[]): void {
    const ws = this.#socket;
    if (ws && ws.readyState === WebSocket.OPEN) this.#sendFrame(ws, [...envelopes]);
  }

  /** Send any text as a frame (invalid input tests). */
  sendRaw(text: string): void {
    this.#socket?.send(text);
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.#socket = null;
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  #check(req: IncomingMessage): number | null {
    if (req.headers.origin !== undefined) return 403;
    const host = req.headers.host;
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return 403;
    if (this.token === null || req.headers.authorization !== `Bearer ${this.token}`) return 401;
    return null;
  }

  #envelope(body: DaemonMessage): DaemonEnvelope {
    return { seq: isSpooled(body) ? ++this.#seq : null, id: randomUUID(), tsMs: Date.now(), body };
  }

  #sendFrame(ws: WebSocket, envelopes: DaemonEnvelope[]): void {
    ws.send(JSON.stringify(daemonFrameSchema.parse(envelopes)));
  }

  #onConnection(ws: WebSocket, req: IncomingMessage): void {
    this.upgrades.push(req.headers);
    const previous = this.#socket;
    this.#socket = ws;
    previous?.close(1000, "replaced by a new connection");
    ws.on("message", (data) => this.#onNodeMessage(String(data)));
    ws.on("close", () => {
      if (this.#socket === ws) this.#socket = null;
    });
    if (!this.sendHello) return;
    this.#sendFrame(ws, [this.#envelope({ type: "hello", ...this.hello() })]);
    if (this.#spool.length > 0) this.#sendFrame(ws, [...this.#spool]);
  }

  #onNodeMessage(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.invalidFromNode++;
      return;
    }
    const parsed = nodeMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.invalidFromNode++;
      return;
    }
    const message = parsed.data;
    this.received.push(message);
    switch (message.type) {
      case "ack": {
        const upTo = message.upToSeq;
        this.ackedSeq = Math.max(this.ackedSeq, upTo);
        this.#spool = this.#spool.filter((e) => (e.seq ?? 0) > upTo);
        break;
      }
      case "pause": {
        this.send(cameraState(message.cameraId, "paused", "talk"));
        const delay = this.pauseReplyMs;
        if (delay === null) break;
        const reply = () =>
          this.send({ type: "paused", requestId: message.requestId, cameraId: message.cameraId });
        if (delay === 0) reply();
        else setTimeout(reply, delay);
        break;
      }
      case "resume":
        this.send(cameraState(message.cameraId, "analysing"));
        break;
      case "behaviour.score":
        if (this.answerBehaviour) {
          this.send({
            type: "behaviour.result",
            ...this.behaviourResult(message.requestId, message.windows),
          });
        }
        break;
      default:
        break;
    }
  }
}

// ---- message bodies -----------------------------------------------------------------------------

export function sample(tsMs: number, overrides: Partial<Sample> = {}): Sample {
  return {
    tsMs,
    box: [0.25, 0.5, 0.125, 0.25],
    score: 0.875,
    stationary: false,
    speed: 0.5,
    ...overrides,
  };
}

export function trackStart(
  trackId: string,
  cameraId: string,
  startMs: number,
  overrides: { class?: TrackClass; presetId?: number | null; first?: Sample } = {},
): DaemonMessage {
  return {
    type: "track.start",
    trackId,
    cameraId,
    class: overrides.class ?? "dog",
    startMs,
    presetId: overrides.presetId ?? null,
    poseEpoch: 0,
    first: overrides.first ?? sample(startMs),
  };
}

export function trackUpdate(
  trackId: string,
  samples: Sample[],
  zones: ZoneEvent[] = [],
  trackClass: TrackClass | null = null,
): DaemonMessage {
  return { type: "track.update", trackId, samples, zones, class: trackClass };
}

export function trackEnd(
  trackId: string,
  endMs: number,
  overrides: {
    reason?: "lost" | "shutdown" | "paused" | "ptz_move";
    class?: TrackClass;
    best?: Sample;
    hits?: { sub: number; tile: number; crop: number };
  } = {},
): DaemonMessage {
  const best = overrides.best ?? sample(endMs - 1000, { score: 0.95 });
  return {
    type: "track.end",
    trackId,
    class: overrides.class ?? "dog",
    endMs,
    reason: overrides.reason ?? "lost",
    stats: {
      maxScore: 0.95,
      medianScore: 0.9,
      samples: 12,
      stationaryMs: 2000,
      movingMs: 8000,
      maxSpeed: 1.25,
      hits: overrides.hits ?? { sub: 12, tile: 0, crop: 0 },
    },
    best: { tsMs: best.tsMs, box: best.box, score: best.score },
  };
}

export function cameraState(
  cameraId: string,
  state: CameraState,
  reason: string | null = null,
  sinceMs = Date.now(),
): DaemonMessage {
  return { type: "camera.state", cameraId, state, reason, sinceMs };
}

/** A camera's main stream pass as health reports it (default: analysing, one tile pass/s). */
export function mainHealth(overrides: Partial<MainHealth> = {}): MainHealth {
  return {
    state: "analysing",
    reason: null,
    fpsIn: 5,
    tilePassesPerS: 1,
    cropsPerS: 0,
    inferPerS: 4,
    tilePassesSkipped: 0,
    staleFrames: 0,
    staticMasked: 0,
    ...overrides,
  };
}

/** A tagger as the hello reports it. */
export function audioModelInfo(overrides: Partial<AudioModelInfo> = {}): AudioModelInfo {
  return {
    name: "tone",
    sha256: "c".repeat(64),
    headVersion: null,
    ep: { active: "cpu", error: null },
    headSha256: null,
    ...overrides,
  };
}

export function audioState(
  cameraId: string,
  state: AudioState,
  reason: string | null = null,
  atMs = Date.now(),
): DaemonMessage {
  return { type: "audio.state", cameraId, state, reason, atMs };
}

export function barkStart(
  episodeId: string,
  cameraId: string,
  startMs: number,
  overrides: { kind?: BarkKind; continuationOf?: string | null } = {},
): DaemonMessage {
  return {
    type: "bark.start",
    episodeId,
    cameraId,
    startMs,
    kind: overrides.kind ?? "bark",
    continuationOf: overrides.continuationOf ?? null,
  };
}

/** A closed episode of 4 windows (hop 480 ms) from startMs to endMs. */
export function barkEnd(
  episodeId: string,
  cameraId: string,
  startMs: number,
  endMs: number,
  overrides: Partial<Omit<BarkEnd, "episodeId" | "cameraId" | "startMs" | "endMs">> = {},
): DaemonMessage {
  return {
    type: "bark.end",
    episodeId,
    cameraId,
    startMs,
    endMs,
    kind: "bark",
    endReason: "quiet",
    continuationOf: null,
    barkCount: 3,
    windows: 4,
    positiveWindows: 3,
    peakScore: 0.9,
    peakMs: startMs + 500,
    meanScore: 0.7,
    confidence: 0.8,
    peaks: { bark: 0.9, howl: 0.1, whine: 0.05, growl: 0.02, dog: 0.95 },
    peakDbfs: -12,
    clipStartMs: Math.max(0, startMs - 3000),
    clipEndMs: endMs + 2000,
    scores: {
      hopMs: 480,
      firstMs: startMs,
      bark: [200, 230, 220, 40],
      howl: [10, 20, 10, 0],
      whine: [5, 5, 5, 5],
      growl: [0, 0, 0, 0],
    },
    tagger: "tone",
    headVersion: null,
    ...overrides,
  };
}

/** A camera's audio pipeline as health reports it (default: listening, nothing open). */
export function audioHealth(overrides: Partial<AudioHealth> = {}): AudioHealth {
  return {
    state: "listening",
    chunksIn: 500,
    chunksDropped: 2,
    restarts: 1,
    windows: 400,
    windowsGated: 300,
    inferMsP50: 4,
    inferMsP95: 9,
    levelDbfsP50: -55,
    floorDbfs: -62,
    lastChunkMs: Date.now(),
    openEpisode: null,
    ...overrides,
  };
}

/** An embedder as the hello reports it (the fake embedder by default). */
export function embedModelInfo(overrides: Partial<EmbedModelInfo> = {}): EmbedModelInfo {
  return { name: "fake", sha256: "e".repeat(64), dim: 384, postureHead: null, ...overrides };
}

/** The daemon's embed health (ready by default, no pose model). */
export function embedHealth(overrides: Partial<EmbedHealth> = {}): EmbedHealth {
  return {
    state: "ready",
    reason: null,
    ep: { active: "cpu", error: null },
    queued: 0,
    embedded: 10,
    dropped: 1,
    cropWriteErrors: 0,
    inferMs: [10, 20, 30, 40],
    pose: null,
    behaviourQueued: 0,
    behaviourDropped: 0,
    ...overrides,
  };
}

/** A pose model as the hello reports it. */
export function poseModelInfo(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    name: "fake-pose",
    sha256: "f".repeat(64),
    input: { width: 256, height: 256 },
    ...overrides,
  };
}

/** A behaviour head as the hello reports it (the design's four classes, 6 steps at 2 Hz). */
export function behaviourHeadInfo(overrides: Partial<BehaviourHeadInfo> = {}): BehaviourHeadInfo {
  return {
    version: 1,
    sha256: "b".repeat(64),
    classes: ["eating", "digging", "toileting", "other"],
    windowSteps: 6,
    stepHz: 2,
    ...overrides,
  };
}

/** Deterministic keypoints inside `box` (`[x, y, w, h]`), scores 0.9. */
export function bodyPose(
  box: readonly [number, number, number, number] = [0.25, 0.5, 0.125, 0.25],
  model = "fake-pose",
): BodyPose {
  const [x, y, w, h] = box;
  return {
    model,
    keypoints: Array.from({ length: POSE_KEYPOINTS }, (_, i) => [
      x + (w * (i % 5)) / 4,
      y + (h * Math.floor(i / 5)) / 3,
      0.9,
    ]),
  };
}

/** A `motion` bucket (10 s from startMs, half of it active by default). */
export function motion(
  cameraId: string,
  startMs: number,
  overrides: { endMs?: number; activeMs?: number; peak?: number } = {},
): DaemonMessage {
  return {
    type: "motion",
    cameraId,
    startMs,
    endMs: overrides.endMs ?? startMs + 10_000,
    activeMs: overrides.activeMs ?? 5000,
    peak: overrides.peak ?? 0.05,
  };
}

/** `main` and `audio` per camera default to null (nothing to report); `embed` too. */
export function health(
  cameras: readonly {
    cameraId: string;
    state: CameraState;
    main?: MainHealth | null;
    audio?: AudioHealth | null;
  }[],
  ep: EpStatus = { active: "cpu", coreml: "off", cuda: "off", error: null },
  embed: EmbedHealth | null = null,
): DaemonMessage {
  return {
    type: "health",
    cameras: cameras.map((c) => ({
      cameraId: c.cameraId,
      state: c.state,
      fpsIn: 10,
      fpsInferred: 5,
      framesDropped: 3,
      decodeRestarts: 0,
      inferMsP50: 32,
      inferMsP95: 40,
      lastFrameMs: Date.now(),
      main: c.main ?? null,
      audio: c.audio ?? null,
    })),
    ep,
    rssBytes: 250_000_000,
    spool: { bytes: 0, oldestMs: null, droppedUpdates: 0 },
    embed,
  };
}

// ---- the process seam ---------------------------------------------------------------------------

/** What the supervisor gets from spawn(): exits when killed, like the daemon on SIGTERM. */
export class FakeDaemonProcess extends EventEmitter {
  static nextPid = 41_000;
  readonly pid = FakeDaemonProcess.nextPid++;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  readonly daemon: FakeDaemon;
  exited = false;

  constructor(daemon: FakeDaemon) {
    super();
    this.daemon = daemon;
  }

  kill(signal = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (!this.exited) {
      this.exited = true;
      this.daemon.stopProcess();
      setImmediate(() => this.exit(0, null));
    }
    return true;
  }

  /** Crash: the process dies without being asked. */
  crash(code = 101): void {
    if (this.exited) return;
    this.exited = true;
    this.daemon.stopProcess();
    this.exit(code, null);
  }

  exit(code: number | null, signal: string | null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }
}

export interface SpawnCall {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}

/** A SpawnFn that "starts" the fake daemon with the token from the child env (DD_DAEMON_TOKEN). */
export function fakeDaemonSpawn(daemon: FakeDaemon) {
  const calls: SpawnCall[] = [];
  const children: FakeDaemonProcess[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, env: options.env });
    const child = new FakeDaemonProcess(daemon);
    children.push(child);
    daemon.boot(options.env?.["DD_DAEMON_TOKEN"] ?? null);
    setImmediate(() => child.emit("spawn"));
    return child as unknown as ChildProcess;
  };
  return { spawn, calls, children, last: () => children.at(-1) };
}
