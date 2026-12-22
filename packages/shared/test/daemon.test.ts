import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BEHAVIOUR_KINEMATICS,
  behaviourSettingsSchema,
  type DaemonEnvelope,
  DEFAULT_BEHAVIOUR_SETTINGS,
  DEFAULT_EMBED_SETTINGS,
  daemonEnvelopeSchema,
  daemonFrameSchema,
  decodeVector,
  EMBED_DIM,
  embedSettingsSchema,
  encodeVector,
  isSpooled,
  type NodeMessage,
  nodeMessageSchema,
  POSE_KEYPOINTS,
  PROTOCOL_VERSION,
} from "../src/daemon/index.js";

// Written by the Rust export test (crates/dd-daemon/src/protocol.rs, `pnpm bindings`) from the
// Rust types, so these are what the daemon really sends and accepts.
const fixtures = JSON.parse(
  readFileSync(new URL("../src/daemon/generated/fixtures.json", import.meta.url), "utf8"),
) as { protocolVersion: number; daemon: DaemonEnvelope[]; node: NodeMessage[] };

const DAEMON_TYPES = [
  "hello",
  "track.start",
  "track.update",
  "track.end",
  "camera.state",
  "health",
  "paused",
  "audio.state",
  "bark.start",
  "bark.end",
  "track.embedding",
  "hello",
  "hello",
  "health",
  "health",
  "motion",
  "track.embedding",
  "behaviour.result",
  "behaviour.result",
  "hello",
  "health",
  "hello",
];
const NODE_TYPES = ["ack", "config", "pose", "pause", "resume", "behaviour.score"];

function envelope(type: string): DaemonEnvelope {
  const found = fixtures.daemon.find((e) => e.body.type === type);
  if (!found) throw new Error(`no ${type} fixture`);
  return structuredClone(found);
}

function node(type: string): Record<string, unknown> {
  const found = fixtures.node.find((m) => m.type === type);
  if (!found) throw new Error(`no ${type} fixture`);
  return structuredClone(found) as Record<string, unknown>;
}

describe("daemon protocol", () => {
  it("has the same protocol version as the Rust crate", () => {
    const rust = readFileSync(
      new URL("../../../crates/dd-daemon/src/protocol.rs", import.meta.url),
      "utf8",
    );
    expect(rust).toContain(`pub const PROTOCOL_VERSION: u32 = ${PROTOCOL_VERSION};`);
    expect(fixtures.protocolVersion).toBe(PROTOCOL_VERSION);
    const hello = envelope("hello").body;
    expect(hello.type === "hello" && hello.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("parses a fixture of every daemon message unchanged", () => {
    expect(fixtures.daemon.map((e) => e.body.type)).toEqual(DAEMON_TYPES);
    for (const e of fixtures.daemon) {
      expect(daemonEnvelopeSchema.parse(e)).toEqual(e);
    }
    expect(daemonFrameSchema.parse(fixtures.daemon)).toEqual(fixtures.daemon);
  });

  it("parses a fixture of every node message unchanged", () => {
    expect(fixtures.node.map((m) => m.type)).toEqual(NODE_TYPES);
    for (const m of fixtures.node) {
      expect(nodeMessageSchema.parse(m)).toEqual(m);
    }
  });

  it("spools everything but hello, health, paused and behaviour.result", () => {
    expect([...new Set(DAEMON_TYPES.filter((type) => isSpooled({ type: type as never })))]).toEqual(
      [
        "track.start",
        "track.update",
        "track.end",
        "camera.state",
        "audio.state",
        "bark.start",
        "bark.end",
        "track.embedding",
        "motion",
      ],
    );
    for (const e of fixtures.daemon) {
      expect(e.seq !== null).toBe(isSpooled(e.body));
    }
  });

  it("rejects envelopes that break the wire rules", () => {
    const bad: unknown[] = [
      { ...envelope("hello"), seq: 1 },
      { ...envelope("track.start"), seq: null },
      { ...envelope("track.start"), seq: 0 },
      { ...envelope("track.start"), id: "not-a-uuid" },
      { ...envelope("paused"), body: { type: "nope" } },
    ];
    const start = envelope("track.start");
    if (start.body.type === "track.start") start.body.first.box = [0.5, 0.5, 1.5, 0.1];
    bad.push(start);
    const end = envelope("track.end");
    if (end.body.type === "track.end") (end.body as { reason: string }).reason = "daemon_restart";
    bad.push(end);
    const health = envelope("health");
    if (health.body.type === "health")
      (health.body.cameras[0] as { cameraId: string }).cameraId = "";
    bad.push(health);
    const mainState = envelope("health");
    const main = mainState.body.type === "health" ? mainState.body.cameras[0]?.main : null;
    if (main) (main as { state: string }).state = "tiling";
    bad.push(mainState);
    const hits = envelope("track.end");
    if (hits.body.type === "track.end") hits.body.stats.hits.tile = -1;
    bad.push(hits);
    const audioState = envelope("health");
    const audio = audioState.body.type === "health" ? audioState.body.cameras[0]?.audio : null;
    if (audio) (audio as { state: string }).state = "muted";
    bad.push(audioState);
    const barkKind = envelope("bark.start");
    if (barkKind.body.type === "bark.start") (barkKind.body as { kind: string }).kind = "meow";
    bad.push(barkKind);
    const unevenScores = envelope("bark.end");
    if (unevenScores.body.type === "bark.end") unevenScores.body.scores.howl.pop();
    bad.push(unevenScores);
    const wideScore = envelope("bark.end");
    if (wideScore.body.type === "bark.end") wideScore.body.scores.bark[0] = 256;
    bad.push(wideScore);
    const longScores = envelope("bark.end");
    if (longScores.body.type === "bark.end") {
      for (const kind of ["bark", "howl", "whine", "growl"] as const)
        longScores.body.scores[kind] = new Array<number>(1201).fill(0);
    }
    bad.push(longScores);
    const backwards = envelope("bark.end");
    if (backwards.body.type === "bark.end") backwards.body.endMs = backwards.body.startMs - 1;
    bad.push(backwards);
    const loudScore = envelope("bark.end");
    if (loudScore.body.type === "bark.end") loudScore.body.peakScore = 1.5;
    bad.push(loudScore);
    const withEmbedding = (patch: Record<string, unknown>): unknown => {
      const e = envelope("track.embedding");
      return { ...e, body: { ...e.body, ...patch } };
    };
    bad.push(
      withEmbedding({ vector: encodeVector(new Float32Array(EMBED_DIM - 1)) }),
      withEmbedding({ vector: "not base64!" }),
      withEmbedding({ vector: "" }),
      withEmbedding({ source: "tile" }),
      withEmbedding({ lighting: "night" }),
      withEmbedding({ cropPath: "../etc/passwd" }),
      withEmbedding({ cropPath: "/abs/path.jpg" }),
      withEmbedding({ posture: { lying: 2, sitting: 0, standing: 0, other: 0 } }),
      withEmbedding({ box: [0.5, 0.5, 1.5, 0.1] }),
      { ...envelope("track.embedding"), seq: null },
    );
    const fast = envelope("track.start");
    if (fast.body.type === "track.start") fast.body.first.speed = 51;
    bad.push(fast);
    const negSpeed = envelope("track.end");
    if (negSpeed.body.type === "track.end") negSpeed.body.stats.maxSpeed = -1;
    bad.push(negSpeed);
    const embedState = fixtures.daemon.find(
      (e) => e.body.type === "health" && e.body.embed !== null,
    );
    if (embedState && embedState.body.type === "health" && embedState.body.embed) {
      const copy = structuredClone(embedState);
      (copy.body as { embed: { state: string } }).embed.state = "warming";
      bad.push(copy);
    }
    const badHead = fixtures.daemon.find(
      (e) => e.body.type === "hello" && e.body.embedModel?.postureHead,
    );
    if (badHead) {
      const copy = structuredClone(badHead);
      (
        copy.body as unknown as { embedModel: { postureHead: { sha256: string } } }
      ).embedModel.postureHead.sha256 = "ABC";
      bad.push(copy);
    }
    for (const value of bad) {
      expect(daemonEnvelopeSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
    expect(daemonFrameSchema.safeParse([]).success).toBe(false);
  });

  it("rejects v5 messages that break their rules", () => {
    const patched = (type: string, patch: (body: Record<string, unknown>) => void): unknown => {
      const e = envelope(type);
      patch(e.body as unknown as Record<string, unknown>);
      return e;
    };
    const pose = (body: Record<string, unknown>) =>
      body["pose"] as { model: string; keypoints: number[][] };
    const bad: unknown[] = [
      patched("motion", (b) => {
        b["activeMs"] = 10_001;
      }),
      patched("motion", (b) => {
        b["endMs"] = b["startMs"];
      }),
      patched("motion", (b) => {
        b["peak"] = 1.5;
      }),
      { ...envelope("motion"), seq: null },
      { ...envelope("behaviour.result"), seq: 3 },
      patched("behaviour.result", (b) => {
        b["status"] = "maybe";
      }),
      patched("behaviour.result", (b) => {
        b["headSha256"] = "abc";
      }),
      patched("behaviour.result", (b) => {
        const [first] = b["results"] as { scores: number[] }[];
        if (first) first.scores = [1.5];
      }),
      patched("track.embedding", (b) => {
        b["purpose"] = "gallery";
      }),
      patched("track.embedding", (b) => {
        pose(b).keypoints.pop();
      }),
      patched("track.embedding", (b) => {
        pose(b).keypoints[0] = [1.5, 0, 0];
      }),
      patched("track.embedding", (b) => {
        pose(b).model = "";
      }),
      // A behaviour sample never has a crop.
      patched("track.embedding", (b) => {
        b["purpose"] = "behaviour";
      }),
      patched("health", (b) => {
        const embed = b["embed"] as { pose: { state: string } };
        embed.pose.state = "warming";
      }),
      patched("health", (b) => {
        (b["embed"] as Record<string, unknown>)["behaviourDropped"] = -1;
      }),
      patched("hello", (b) => {
        (b["behaviourHead"] as Record<string, unknown>)["windowSteps"] = 0;
      }),
      patched("hello", (b) => {
        (b["poseModel"] as Record<string, unknown>)["sha256"] = "ABC";
      }),
    ];
    for (const value of bad) {
      expect(daemonEnvelopeSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }

    const score = node("behaviour.score");
    const windows = score["windows"] as { windowId: string; steps: unknown[] }[];
    const step = windows[0]?.steps[0] as Record<string, unknown>;
    const withStep = (patch: Record<string, unknown>) => ({
      ...score,
      windows: [{ ...windows[0], steps: [{ ...step, ...patch }] }],
    });
    const badNode: unknown[] = [
      withStep({ vector: encodeVector(new Float32Array(EMBED_DIM - 1)) }),
      withStep({ keypoints: [[0, 0, 0]] }),
      withStep({ kinematics: [0, 0] }),
      { ...score, windows: new Array(65).fill(windows[1]) },
      { ...score, windows: [{ ...windows[0], steps: [] }] },
      { ...score, windows: [{ ...windows[0], windowId: "" }] },
      { ...score, requestId: "" },
    ];
    for (const value of badNode) {
      expect(nodeMessageSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it("carries pose, motion and behaviour in the fixtures", () => {
    const bodies = fixtures.daemon.map((e) => e.body);
    const embeddings = bodies.filter((b) => b.type === "track.embedding");
    expect(embeddings.map((b) => b.type === "track.embedding" && b.purpose)).toEqual([
      "identity",
      "behaviour",
    ]);
    const identity = embeddings[0];
    expect(identity?.type === "track.embedding" && identity.pose?.keypoints).toHaveLength(
      POSE_KEYPOINTS,
    );
    const behaviour = embeddings[1];
    expect(behaviour?.type === "track.embedding" && behaviour.cropPath).toBeNull();
    const motion = bodies.find((b) => b.type === "motion");
    expect(motion?.type === "motion" && motion.activeMs).toBe(4500);
    const hello = bodies.find((b) => b.type === "hello");
    expect(hello?.type === "hello" && hello.behaviourHead?.classes).toEqual([
      "eating",
      "digging",
      "toileting",
      "other",
    ]);
    const config = node("config");
    const settings = config["settings"] as { behaviour: unknown };
    expect(settings.behaviour).toEqual(DEFAULT_BEHAVIOUR_SETTINGS);
    expect(behaviourSettingsSchema.parse(DEFAULT_BEHAVIOUR_SETTINGS)).toEqual(
      DEFAULT_BEHAVIOUR_SETTINGS,
    );
    for (const patch of [{ sampleHz: 5 }, { sampleHz: -1 }, { maxPerSecond: 0 }, { maxSpeed: 0 }]) {
      expect(
        behaviourSettingsSchema.safeParse({ ...DEFAULT_BEHAVIOUR_SETTINGS, ...patch }).success,
      ).toBe(false);
    }
    expect(
      behaviourSettingsSchema.safeParse({ ...DEFAULT_BEHAVIOUR_SETTINGS, sampleHz: 0 }).success,
    ).toBe(true);
    const score = node("behaviour.score");
    const steps =
      (score["windows"] as { steps: ({ kinematics: number[] } | null)[] }[])[0]?.steps ?? [];
    expect(steps).toHaveLength(6);
    expect(steps[3]).toBeNull();
    expect(steps[0]?.kinematics).toHaveLength(BEHAVIOUR_KINEMATICS);
  });

  it("carries embeddings, speeds and the embedder in the fixtures", () => {
    const bodies = fixtures.daemon.map((e) => e.body);
    const start = bodies.find((b) => b.type === "track.start");
    expect(start?.type === "track.start" && start.first.speed).toBe(0.5);
    const end = bodies.find((b) => b.type === "track.end");
    expect(end?.type === "track.end" && end.stats.maxSpeed).toBe(2.5);
    const hellos = bodies.filter((b) => b.type === "hello");
    expect(
      hellos.map((h) => (h.type === "hello" ? (h.embedModel?.postureHead?.version ?? null) : -1)),
    ).toEqual([1, null, null, 1, 1]);
    expect(hellos.map((h) => h.type === "hello" && h.embedModel === null)).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(hellos.map((h) => h.type === "hello" && h.poseModel === null)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
    const healths = bodies.filter((b) => b.type === "health");
    expect(healths.map((h) => h.type === "health" && h.embed?.state)).toEqual([
      "ready",
      undefined,
      "no_model",
      "ready",
    ]);
    expect(healths.map((h) => h.type === "health" && h.embed?.pose?.state)).toEqual([
      "ready",
      undefined,
      "wrong_model",
      "ready",
    ]);
  });

  it("carries the CUDA states and where every model runs (protocol 6)", () => {
    const bodies = fixtures.daemon.map((e) => e.body);
    const eps = bodies.flatMap((b) => (b.type === "health" || b.type === "hello" ? [b.ep] : []));
    expect(eps.map((ep) => `${ep.active}/${ep.cuda}`)).toContain("cuda/ready");
    expect(eps.some((ep) => ep.cuda === "failed" && ep.active === "cpu" && ep.error)).toBe(true);
    const hello = bodies.find((b) => b.type === "hello");
    expect(hello?.type === "hello" && hello.audioModel?.ep.active).toBe("cuda");
    const health = bodies.find((b) => b.type === "health");
    if (health?.type !== "health") throw new Error("no health fixture");
    expect(health.embed?.ep).toEqual({ active: "cuda", error: null });
    expect(health.embed?.pose?.ep.active).toBe("cpu");
    expect(health.embed?.pose?.ep.error).toMatch(/CUDA/);
  });

  it("decodes the Rust-encoded embedding vector", () => {
    const e = fixtures.daemon.find((x) => x.body.type === "track.embedding");
    if (e?.body.type !== "track.embedding") throw new Error("no track.embedding fixture");
    const vector = decodeVector(e.body.vector);
    expect(vector).toHaveLength(EMBED_DIM);
    // Rust base64 length is ceil(dim * 4 / 3) rounded to a multiple of 4.
    expect(e.body.vector).toHaveLength(Math.ceil((EMBED_DIM * 4) / 3) * 4);
    const norm = Math.hypot(...vector);
    expect(norm).toBeCloseTo(1, 5);
    // The Rust fixture value i is ((i % 7) - 3) / norm of the raw ramp.
    const raw = Array.from({ length: EMBED_DIM }, (_, i) => (i % 7) - 3);
    const rawNorm = Math.hypot(...raw);
    for (let i = 0; i < EMBED_DIM; i += 1) {
      expect(vector[i]).toBeCloseTo((raw[i] ?? 0) / rawNorm, 6);
    }
    expect(decodeVector(encodeVector(vector))).toEqual(vector);
    expect(encodeVector(vector)).toBe(e.body.vector);
    expect(() => decodeVector("@@@@")).toThrow();
  });

  it("validates embedding settings", () => {
    expect(embedSettingsSchema.parse(DEFAULT_EMBED_SETTINGS)).toEqual(DEFAULT_EMBED_SETTINGS);
    const config = node("config");
    const settings = config["settings"] as { embed: unknown };
    expect(settings.embed).toEqual(DEFAULT_EMBED_SETTINGS);
    for (const patch of [
      { maxPerSecond: 0 },
      { maxPerTrack: 0 },
      { intervalMs: 50 },
      { minCropPx: 0 },
      { steadyIntervalMs: 1000 },
    ]) {
      expect(embedSettingsSchema.safeParse({ ...DEFAULT_EMBED_SETTINGS, ...patch }).success).toBe(
        false,
      );
    }
  });

  it("rejects invalid node messages", () => {
    const config = node("config");
    const settings = config["settings"] as Record<string, unknown>;
    const audioSettings = settings["audio"] as Record<string, unknown>;
    const zones = config["zones"] as Record<string, unknown>[];
    const cameras = config["cameras"] as Record<string, unknown>[];
    const twoPoints = [
      [0, 0],
      [1, 1],
    ];
    const outside = [
      [0, 0],
      [1, 1],
      [1.5, 0],
    ];
    const bad: unknown[] = [
      { ...node("ack"), upToSeq: -1 },
      { ...node("pause"), reason: "privacy" },
      { ...node("pose"), presetId: 0 },
      { type: "shutdown" },
      { ...config, settings: { ...settings, idleFps: 3 } },
      { ...config, settings: { ...settings, minArea: 0.7 } },
      { ...config, settings: { ...settings, tileFps: 3 } },
      { ...config, settings: { ...settings, cropFps: 10 } },
      { ...config, cameras: [{ ...cameras[0], mainInputUrl: "http://127.0.0.1/garden_main" }] },
      { ...config, cameras: [{ ...cameras[1], mainInputUrl: undefined }] },
      { ...config, settings: { ...settings, audio: { ...audioSettings, gateDbfs: 5 } } },
      {
        ...config,
        settings: {
          ...settings,
          audio: {
            ...audioSettings,
            thresholds: { ...(audioSettings["thresholds"] as object), bark: 1.5 },
          },
        },
      },
      { ...config, settings: { ...settings, audio: { ...audioSettings, kinds: [] } } },
      { ...config, cameras: [{ ...cameras[0], audioInputUrl: "http://127.0.0.1/garden?audio" }] },
      { ...config, cameras: [{ ...cameras[1], audioInputUrl: undefined }] },
      { ...config, zones: [{ ...zones[0], polygon: twoPoints }] },
      { ...config, zones: [{ ...zones[0], polygon: outside }] },
    ];
    for (const value of bad) {
      expect(nodeMessageSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });
});
