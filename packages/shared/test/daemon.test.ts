import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type DaemonEnvelope,
  daemonEnvelopeSchema,
  daemonFrameSchema,
  isSpooled,
  type NodeMessage,
  nodeMessageSchema,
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
];
const NODE_TYPES = ["ack", "config", "pose", "pause", "resume"];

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

  it("spools everything but hello, health and paused", () => {
    expect(DAEMON_TYPES.filter((type) => isSpooled({ type: type as never }))).toEqual([
      "track.start",
      "track.update",
      "track.end",
      "camera.state",
      "audio.state",
      "bark.start",
      "bark.end",
    ]);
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
    for (const value of bad) {
      expect(daemonEnvelopeSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
    expect(daemonFrameSchema.safeParse([]).success).toBe(false);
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
