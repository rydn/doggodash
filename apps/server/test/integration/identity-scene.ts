// Shared by identity.int.test.ts (fake embedder) and identity-dinov2.int.test.ts (real DINOv2-S):
// the two-dogs scene's truth, the server config, the stack probes and the CPU sampling. Each suite
// file has its own ports, so the two can run side by side.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { trackEmbeddings, trackIdentities, trackSamples, tracks } from "@doggodash/db";
import { ensureDogPhoto, type FakeCamera, type FakePorts, TWO_DOGS } from "@doggodash/fake-camera";
import type { Crop, Gallery, ServerEvent } from "@doggodash/shared";
import { and, asc, eq, gte, inArray, lt } from "drizzle-orm";
import { expect } from "vitest";
import type { Services } from "../../src/services.js";
import {
  type ApiClient,
  executable,
  FFMPEG,
  FFPROBE,
  GO2RTC,
  REPO_ROOT,
  RUN_INT,
  readSetupToken,
  type Stack,
} from "./helpers.js";

const run = promisify(execFile);

export const RTSP_USER = "devuser";
export const RTSP_PASS = "devpass-identity";
export const CAMERA = "fake-1";
export const MAX_SESSIONS = 2;
export const CYCLE_MS = TWO_DOGS.cycleS * 1000;
/** Tracks of a cycle have ended by then (both dogs run out at 46.5 s). */
export const CYCLE_DONE_MS = 52_000;
/** dd-vision LifecycleConfig::max_lost_stationary_ms: a track lost while stationary ends this
 * long after it was last seen (not configurable from server.yaml). */
export const MAX_LOST_STATIONARY_MS = 60_000;
export const SEGMENT_SECONDS = 10;
export const DOG_GROUP = ["dog", "cat"] as const;

export const DAEMON_BIN =
  process.env["DD_DAEMON_BIN"] ??
  [
    join(REPO_ROOT, "target", "release", "dd-daemon"),
    join(REPO_ROOT, "target", "debug", "dd-daemon"),
  ].find(executable) ??
  join(REPO_ROOT, "target", "release", "dd-daemon");
export const MODEL = process.env["DD_MODEL_PATH"] ?? join(REPO_ROOT, "models", "rfdetr-n.onnx");
export const DINOV2 = process.env["DD_DINOV2_MODEL"] ?? join(REPO_ROOT, "models", "dinov2-s.onnx");

export const sha256Of = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

export async function preconditions(): Promise<{ missing: string[]; photo: string | null }> {
  const missing: string[] = [];
  if (!executable(GO2RTC)) missing.push(`go2rtc (${GO2RTC})`);
  if (!(existsSync(FFMPEG) || FFMPEG === "ffmpeg")) missing.push("ffmpeg");
  if (!executable(DAEMON_BIN))
    missing.push(`dd-daemon (cargo build --release -p dd-daemon, or DD_DAEMON_BIN)`);
  if (!existsSync(MODEL)) missing.push(`RF-DETR model (${MODEL}; models/MODELS.md)`);
  if (missing.length > 0) return { missing, photo: null };
  const photo = await ensureDogPhoto();
  if (!photo.path) return { missing: [`dog photo: ${photo.skip}`], photo: null };
  return { missing, photo: photo.path };
}

export const pre = RUN_INT ? await preconditions() : { missing: ["RUN_INT"], photo: null };
if (pre.missing.length > 0 && RUN_INT) {
  console.warn(`identity integration test skipped, missing: ${pre.missing.join("; ")}`);
}
export const dinoMissing =
  pre.missing.length > 0
    ? pre.missing
    : existsSync(DINOV2)
      ? []
      : [`DINOv2-S model (${DINOV2}; tools/export-dinov2, models/MODELS.md)`];
if (pre.missing.length === 0 && dinoMissing.length > 0) {
  console.warn(`identity integration test: DINOv2 suite skipped, missing: ${dinoMissing[0]}`);
}
if (pre.missing.length === 0) {
  console.log(
    `identity integration test: dd-daemon ${DAEMON_BIN} sha256 ${sha256Of(DAEMON_BIN).slice(0, 16)}`,
  );
}

export type Track = typeof tracks.$inferSelect;
export type Embedding = typeof trackEmbeddings.$inferSelect;
export type DogName = "A" | "B";
export type Truth = DogName | "mixed";

/**
 * The scene's truth for a box: A is always in the left half, B in the right (they never cross).
 * The tracker sometimes switches dogs (it has jumped from A to B, two body lengths away, when
 * play started), so a track's truth comes from where its crops were cut, which is what the
 * matcher sees: all on one side names that dog, both sides is "mixed" (what a user would answer
 * in the review). A track without crops takes the side most of its samples were on.
 */
export const truthOfX = (centreX: number): DogName => (centreX < 0.5 ? "A" : "B");
export const truthOfCrop = (c: Crop): DogName => truthOfX(c.box.x + c.box.w / 2);

export function serverYaml(o: {
  dir: string;
  go2rtc: { api: number; rtsp: number; webrtc: number };
  analyticsPort: number;
  analytics: string[];
}): string {
  const dataDir = join(o.dir, "data");
  const recordingsDir = join(o.dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  const extra = o.analytics.map((line) => `  ${line}\n`).join("");
  return `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${recordingsDir}
  segment_seconds: ${SEGMENT_SECONDS}
  retention_days: 14
  min_free_gib: 0
  min_free_percent: 0
http: { host: 127.0.0.1, port: 18984, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: ${o.go2rtc.api}
  rtsp_port: ${o.go2rtc.rtsp}
  webrtc_listen: "127.0.0.1:${o.go2rtc.webrtc}"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
analytics:
  enabled: true
  binary: ${DAEMON_BIN}
  port: ${o.analyticsPort}
  model: ${MODEL}
  model_sha256: "${sha256Of(MODEL)}"
  # CPU only: a cold CoreML compile would only slow the test down.
  execution_provider: cpu
  # The dogs are a third of the frame high: the sub stream finds them, no main stream pass.
  tile_fps: 0
  idle_fps: 5
  active_fps: 10
${extra}log_level: info
`;
}

export function camerasYaml(ports: FakePorts): string {
  return `version: 1
cameras:
  - id: ${CAMERA}
    name: Fake 1
    host: 127.0.0.1
    rtsp: { port: ${ports.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: ${CAMERA}-main, sub_path: ${CAMERA}-sub }
    onvif: { port: ${ports.onvifBase} }
`;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
/** Start (Unix ms) of the first scene cycle that begins at or after `ms`. */
export const cycleAtOrAfter = (ms: number) => Math.ceil(ms / CYCLE_MS) * CYCLE_MS;

/** Reads the server's SSE stream (/api/events) into `events` until stopped. */
export function sseReader(origin: string, cookie: string) {
  const events: ServerEvent[] = [];
  const abort = new AbortController();
  const done = (async () => {
    const res = await fetch(`${origin}/api/events`, {
      headers: { origin, cookie, accept: "text/event-stream" },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE answered ${res.status}`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) break;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n");
        if (data) events.push(JSON.parse(data) as ServerEvent);
      }
    }
  })().catch((err: unknown) => {
    if (!abort.signal.aborted) throw err;
  });
  return {
    events,
    stop: async () => {
      abort.abort();
      await done.catch(() => {});
    },
  };
}

/** Cumulative CPU seconds of a process (ps TIME: [[dd-]hh:]mm:ss.ss), 0 when it is gone. */
export async function cpuSeconds(pid: number): Promise<number> {
  const out = await run("ps", ["-o", "time=", "-p", String(pid)]).then(
    (r) => r.stdout.trim(),
    () => "",
  );
  if (!out) return 0;
  const [days, rest] = out.includes("-") ? out.split("-") : ["0", out];
  const parts = (rest ?? "").split(":").map(Number);
  let s = 0;
  for (const part of parts) s = s * 60 + part;
  return Number(days) * 86400 + s;
}

/** The dd-daemon child of this process: pid and resident set size (MiB). */
export async function daemonProcess(): Promise<{ pid: number; rssMiB: number } | null> {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,rss=,command="]);
  for (const line of stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m && Number(m[2]) === process.pid && (m[4] ?? "").startsWith(DAEMON_BIN)) {
      return { pid: Number(m[1]), rssMiB: Number(m[3]) / 1024 };
    }
  }
  return null;
}

/** Daemon CPU (% of one core) from now until `untilMs`. */
export async function daemonCpuUntil(untilMs: number): Promise<{ pct: number; rssMiB: number }> {
  const proc = await daemonProcess();
  if (!proc) throw new Error("no dd-daemon child process");
  const t0 = Date.now();
  const c0 = await cpuSeconds(proc.pid);
  await sleep(untilMs - Date.now());
  const c1 = await cpuSeconds(proc.pid);
  const rss = (await daemonProcess())?.rssMiB ?? proc.rssMiB;
  return { pct: ((c1 - c0) / ((Date.now() - t0) / 1000)) * 100, rssMiB: rss };
}

/** Everything one suite needs: the stack, the fake camera, an API client and DB probes. */
export function suite(
  get: () => { stack: Stack | null; fake: FakeCamera | null; api: ApiClient | null },
) {
  const services = (): Services => {
    const { stack } = get();
    if (!stack) throw new Error("stack is not running");
    return stack.server.services;
  };
  const api = (): ApiClient => {
    const { api } = get();
    if (!api) throw new Error("not signed in");
    return api;
  };
  const db = () => services().db.db;
  const cycleTracks = (cycleMs: number): Track[] =>
    db()
      .select()
      .from(tracks)
      .where(
        and(
          eq(tracks.cameraId, CAMERA),
          inArray(tracks.class, [...DOG_GROUP]),
          gte(tracks.startMs, cycleMs),
          lt(tracks.startMs, cycleMs + CYCLE_MS),
        ),
      )
      .orderBy(asc(tracks.startMs))
      .all();
  const embeddingsOf = (trackId: number): Embedding[] =>
    db()
      .select()
      .from(trackEmbeddings)
      .where(eq(trackEmbeddings.trackId, trackId))
      .orderBy(asc(trackEmbeddings.tsMs))
      .all();
  const identityOf = (trackId: number) =>
    db().select().from(trackIdentities).where(eq(trackIdentities.trackId, trackId)).get();
  const truthOf = (t: Track): Truth => {
    const sides = new Set(embeddingsOf(t.id).map((e) => truthOfX(e.x + e.w / 2)));
    if (sides.size === 2) return "mixed";
    const [side] = [...sides];
    if (side) return side;
    const xs = db()
      .select({ x: trackSamples.x, w: trackSamples.w })
      .from(trackSamples)
      .where(eq(trackSamples.trackId, t.id))
      .all()
      .map((p) => p.x + p.w / 2);
    if (xs.length === 0) return truthOfX(t.bestX + t.bestW / 2);
    return xs.filter((x) => x < 0.5).length * 2 >= xs.length ? "A" : "B";
  };
  return {
    truthOf,
    /** Tracks the matcher can name: 2+ crops (minVotes), all of one dog. */
    voting: (ts: Track[]): Array<Track & { truth: DogName }> =>
      ts.flatMap((t) => {
        const truth = truthOf(t);
        return truth !== "mixed" && embeddingsOf(t.id).length >= 2 ? [{ ...t, truth }] : [];
      }),
    services,
    api,
    cycleTracks,
    embeddingsOf,
    identityOf,
    embed: () => services().analytics.analyticsStatus().embed,
    fakeSessions: async () =>
      (await get().fake?.status())?.cameras.find((c) => c.id === CAMERA)?.sessions ?? 0,
    go2rtcConsumers: async (): Promise<{ main: number; sub: number }> => {
      const s = services();
      const res = await fetch(s.go2rtc.apiUrl("/api/streams"), {
        headers: s.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      const body = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
      return {
        main: body[`${CAMERA}_main`]?.consumers?.length ?? 0,
        sub: body[`${CAMERA}_sub`]?.consumers?.length ?? 0,
      };
    },
    async signIn(runDir: string): Promise<void> {
      const res = await api().post("/api/auth/setup", {
        setupToken: readSetupToken(runDir),
        username: "admin",
        password: "correct horse battery",
      });
      if (res.status !== 204) throw new Error(`setup answered ${res.status}`);
    },
    /**
     * Waits until every dog-group track of the cycle has ended (and late embeddings landed).
     * Usually by CYCLE_DONE_MS + 20 s. A track lost while stationary ends only
     * MAX_LOST_STATIONARY_MS after it was last seen (resting A sometimes has a second track that
     * the run phase does not pick up), so the wait extends to that end, never past the cycle
     * after this one.
     */
    async cycleDone(cycleMs: number): Promise<Track[]> {
      await sleep(cycleMs + CYCLE_DONE_MS - Date.now());
      const usual = cycleMs + CYCLE_DONE_MS + 20_000;
      const ceiling = cycleMs + 2 * CYCLE_MS;
      const what = `the tracks of the cycle at ${new Date(cycleMs).toISOString()} to end`;
      let waitedFor: number[] = [];
      let done: Track[];
      for (;;) {
        const ts = cycleTracks(cycleMs);
        const open = ts.filter((t) => t.endMs === null);
        if (ts.length > 0 && open.length === 0) {
          done = ts;
          break;
        }
        // Lost moving tracks end 3 s after they were last seen; stationary ones 60 s after.
        const deadline = Math.min(
          ceiling,
          Math.max(usual, ...open.map((t) => t.lastSeenMs + MAX_LOST_STATIONARY_MS + 5_000)),
        );
        if (Date.now() > deadline) {
          const info = open.map((t) => ({
            id: t.id,
            class: t.class,
            startS: (t.startMs - cycleMs) / 1000,
            lastSeenS: (t.lastSeenMs - cycleMs) / 1000,
            x: Number((t.bestX + t.bestW / 2).toFixed(3)),
          }));
          console.log(`open tracks of the cycle at +0 s: ${JSON.stringify(info)}`);
          throw new Error(
            `timed out at +${((Date.now() - cycleMs) / 1000).toFixed(1)} s waiting for ${what}`,
          );
        }
        if (Date.now() > usual) waitedFor = open.map((t) => t.id);
        await sleep(500);
      }
      if (waitedFor.length > 0) {
        console.log(
          `${what}: waited until +${((Date.now() - cycleMs) / 1000).toFixed(1)} s for the lost ` +
            `stationary tracks ${JSON.stringify(waitedFor)}`,
        );
      }
      // The embed thread lags the pipeline by up to its 8-job queue.
      await sleep(1500);
      return done.length === cycleTracks(cycleMs).length ? cycleTracks(cycleMs) : done;
    },
    /** All crops of a time range (every page). */
    async crops(q: Record<string, string | number>): Promise<Crop[]> {
      const out: Crop[] = [];
      let cursor: string | null = null;
      do {
        const params: URLSearchParams = new URLSearchParams({
          cameraId: CAMERA,
          limit: "200",
          order: "time",
          ...Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])),
          ...(cursor ? { cursor } : {}),
        });
        const res: { status: number; body: { items: Crop[]; nextCursor: string | null } } =
          await api().get<{ items: Crop[]; nextCursor: string | null }>(
            `/api/identity/crops?${params}`,
          );
        if (res.status !== 200) throw new Error(`crops answered ${res.status}`);
        out.push(...res.body.items);
        cursor = res.body.nextCursor;
      } while (cursor);
      return out;
    },
    /** Labels crops from the scene truth; returns how many per dog. */
    async labelCrops(items: Crop[], dogs: Record<DogName, number>) {
      const counts: Record<DogName, number> = { A: 0, B: 0 };
      for (let i = 0; i < items.length; i += 200) {
        const page = items.slice(i, i + 200);
        const res = await api().post<{ updated: number; refused: unknown[] }>(
          "/api/identity/crops/labels",
          {
            items: page.map((c) => ({
              embeddingId: c.embeddingId,
              identity: "dog",
              dogId: dogs[truthOfCrop(c)],
            })),
          },
        );
        expect(res.status).toBe(200);
        expect(res.body.refused).toEqual([]);
        expect(res.body.updated).toBe(page.length);
      }
      for (const c of items) counts[truthOfCrop(c)] += 1;
      return counts;
    },
    gallery: async () => (await api().get<Gallery>("/api/identity/gallery")).body,
  };
}

/** One line per track, for the log. */
export function describeTracks(
  label: string,
  cycleMs: number,
  ts: Track[],
  embeddingsOf: (id: number) => Embedding[],
  identityOf: (id: number) => typeof trackIdentities.$inferSelect | undefined,
  dogNames: Map<number, DogName>,
  truthOf: (t: Track) => Truth,
) {
  console.log(
    `${label}:`,
    JSON.stringify(
      ts.map((t) => {
        const id = identityOf(t.id);
        const em = embeddingsOf(t.id);
        return {
          id: t.id,
          class: t.class,
          s: [(t.startMs - cycleMs) / 1000, ((t.endMs ?? t.startMs) - cycleMs) / 1000],
          x: Number((t.bestX + t.bestW / 2).toFixed(3)),
          truth: truthOf(t),
          embeddings: em.length,
          lighting: [...new Set(em.map((e) => e.lighting))],
          auto: id?.autoStatus,
          autoDog: id?.autoDogId == null ? null : dogNames.get(id.autoDogId),
          effective: id?.effectiveStatus,
          dog: id?.effectiveDogId == null ? null : dogNames.get(id.effectiveDogId),
          votes: id?.autoVotes,
        };
      }),
    ),
  );
}

/** Nearest-centroid accuracy with each crop left out of its own centroid. */
export function leaveOneOutAccuracy(items: Array<{ v: Float32Array; dog: DogName }>): number {
  const dim = items[0]?.v.length ?? 0;
  const sums: Record<DogName, Float64Array> = {
    A: new Float64Array(dim),
    B: new Float64Array(dim),
  };
  const n: Record<DogName, number> = { A: 0, B: 0 };
  for (const it of items) {
    n[it.dog] += 1;
    for (let i = 0; i < dim; i++) sums[it.dog][i] = (sums[it.dog][i] ?? 0) + (it.v[i] ?? 0);
  }
  const cos = (v: Float32Array, sum: Float64Array, minus: Float32Array | null) => {
    let dot = 0;
    let norm = 0;
    for (let i = 0; i < dim; i++) {
      const c = (sum[i] ?? 0) - (minus ? (minus[i] ?? 0) : 0);
      dot += (v[i] ?? 0) * c;
      norm += c * c;
    }
    return norm > 0 ? dot / Math.sqrt(norm) : -1;
  };
  let correct = 0;
  for (const it of items) {
    const other: DogName = it.dog === "A" ? "B" : "A";
    const own = cos(it.v, sums[it.dog], it.v);
    if (own > cos(it.v, sums[other], null)) correct += 1;
  }
  return items.length > 0 ? correct / items.length : 0;
}

export const vectorOf = (e: Embedding) =>
  new Float32Array(e.vector.buffer.slice(e.vector.byteOffset, e.vector.byteOffset + e.dim * 4));
