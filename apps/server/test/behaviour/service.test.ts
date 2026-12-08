import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  activitySegments,
  behaviourLabels,
  behaviourSamples,
  behaviourSegments,
  behaviourWindows,
  captions,
  type Db,
  trackIdentities,
} from "@doggodash/db";
import { behaviourStatusSchema, defaultIdentitySettings } from "@doggodash/shared";
import { type NodeMessage, nodeMessageSchema } from "@doggodash/shared/daemon";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveEndedTrack } from "../../src/activity/derive.js";
import { evaluateBehaviour } from "../../src/behaviour/evaluation.js";
import { reviewQueue } from "../../src/behaviour/review.js";
import { deriveSettings } from "../../src/identity/settings.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { tempDir } from "../helpers.js";
import { insertDog, insertMovingSamples, insertSpan } from "../identity/fixture.js";
import {
  behaviourHarness,
  head,
  insertSamples,
  insertWindow,
  SHA_A,
  SHA_B,
  T0,
} from "./fixture.js";

const DAY = 86_400_000;
const TRAINER = resolve(fileURLToPath(import.meta.url), "../../../../../tools/behaviour-head");
// The trainer check runs where uv and the trainer's environment exist (dev machines with
// the behaviour-head venv); elsewhere the export test's one-pose-model assertions stand in for it.
const hasUv = spawnSync("uv", ["--version"]).status === 0 && existsSync(join(TRAINER, ".venv"));

function label(
  db: Db,
  trackId: number | null,
  startMs: number,
  endMs: number,
  kind: "eating" | "digging" | "toileting" | "other" | "not_visible",
  cameraId = "fake-1",
): void {
  db.insert(behaviourLabels)
    .values({ cameraId, trackId, startMs, endMs, label: kind, createdMs: T0, updatedMs: T0 })
    .run();
}

describe("behaviour scoring", () => {
  let h: ReturnType<typeof behaviourHarness>;
  let sent: NodeMessage[];
  beforeEach(() => {
    h = behaviourHarness();
    sent = [];
    h.service.setSender((m) => {
      sent.push(m);
      return true;
    });
  });
  afterEach(() => h.db.sqlite.close());

  const db = () => h.db.db;
  const score = (eating: number) => (m: NodeMessage) => {
    if (m.type !== "behaviour.score") throw new Error("not a score request");
    h.service.onResult({
      requestId: m.requestId,
      status: "ok",
      reason: null,
      headSha256: h.service.headSha(),
      results: m.windows.map((w) => ({ windowId: w.windowId, scores: [eating, 0, 0, 1 - eating] })),
    });
  };

  it("scores windows through the daemon, derives segments and backfills a new head", () => {
    const dog = insertDog(db(), "Dog A");
    const { id } = insertTrack(db(), { startMs: T0, endMs: T0 + 20_000 });
    db()
      .insert(trackIdentities)
      .values({ trackId: id, effectiveStatus: "dog", effectiveDogId: dog })
      .onConflictDoNothing()
      .run();
    insertSamples(db(), id, T0 + 1000, 16, { pose: true });

    // No head: nothing is sent; the status says so.
    h.service.scoreNow();
    expect(sent).toHaveLength(0);
    expect(behaviourStatusSchema.parse(h.service.status())).toMatchObject({ state: "no_head" });

    h.service.setDaemon({ head: head(SHA_A), embedder: true });
    h.service.scoreNow();
    expect(sent).toHaveLength(1);
    const request = nodeMessageSchema.parse(sent[0]);
    if (request.type !== "behaviour.score") throw new Error("expected behaviour.score");
    expect(request.windows.length).toBeGreaterThan(0);
    for (const w of request.windows) {
      expect(w.windowId).toMatch(new RegExp(`^${id}:\\d+$`));
      expect(w.steps.length).toBeGreaterThanOrEqual(5);
      expect(w.steps.every((s) => s !== null && s.keypoints !== null)).toBe(true);
    }
    // One request in flight: a tick before the answer sends nothing.
    h.service.scoreNow();
    expect(sent).toHaveLength(1);

    score(0.9)(request);
    const windows = db().select().from(behaviourWindows).all();
    expect(windows).toHaveLength(request.windows.length);
    expect(JSON.parse(windows[0]?.scores ?? "{}")).toMatchObject({
      eating: 0.9,
      other: expect.any(Number),
    });
    const segments = db().select().from(behaviourSegments).all();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ trackId: id, dogId: dog, kind: "eating", headSha: SHA_A });
    expect(h.events).toContainEqual({ type: "activity.updated", trackId: id });

    // Everything scored: nothing more to send.
    h.service.scoreNow();
    expect(sent).toHaveLength(1);
    const status = behaviourStatusSchema.parse(h.service.status());
    expect(status).toMatchObject({ state: "ready", backlog: 0, head: { sha256: SHA_A } });
    expect(status.windowsPerMin).toBeGreaterThan(0);

    // A new head re-scores the stored windows (rows replaced, not added).
    h.service.setDaemon({ head: head(SHA_B), embedder: true });
    h.service.scoreNow();
    expect(sent).toHaveLength(2);
    score(0.1)(sent[1] as NodeMessage);
    const rescored = db().select().from(behaviourWindows).all();
    expect(rescored).toHaveLength(windows.length);
    expect(rescored.every((w) => w.headSha === SHA_B)).toBe(true);
    expect(db().select().from(behaviourSegments).all()).toHaveLength(0);
  });

  it("waits for open tracks to settle, keeps busy windows and survives no_head", () => {
    const { id } = insertTrack(db(), { startMs: T0, endMs: null });
    h.now.ms = T0 + 9000;
    insertSamples(db(), id, T0 + 1000, 16);
    h.service.setDaemon({ head: head(), embedder: true });
    h.service.scoreNow();
    const first = sent[0];
    if (first?.type !== "behaviour.score") throw new Error("expected behaviour.score");
    // Windows ending after now - 5 s are not sent yet.
    for (const w of first.windows) {
      expect(Number(w.windowId.split(":")[1]) + 3000).toBeLessThanOrEqual(T0 + 4000);
    }
    h.service.onResult({
      requestId: first.requestId,
      status: "busy",
      reason: null,
      headSha256: null,
      results: [],
    });
    h.now.ms = T0 + 60_000;
    h.service.scoreNow();
    const second = sent[1];
    if (second?.type !== "behaviour.score") throw new Error("expected behaviour.score");
    expect(second.windows.slice(0, first.windows.length).map((w) => w.windowId)).toEqual(
      first.windows.map((w) => w.windowId),
    );
    h.service.onResult({
      requestId: second.requestId,
      status: "no_head",
      reason: "head embedding sha does not match the loaded model",
      headSha256: null,
      results: [],
    });
    expect(h.service.status().state).toBe("wrong_models");
    expect(db().select().from(behaviourWindows).all()).toHaveLength(0);
  });

  it("moves segments with the track's identity and reports off without sampling", () => {
    const dog = insertDog(db(), "Dog B");
    const { id } = insertTrack(db(), { startMs: T0 });
    db()
      .insert(behaviourSegments)
      .values({
        trackId: id,
        dogId: null,
        cameraId: "fake-1",
        kind: "eating",
        startMs: T0,
        endMs: T0 + 4000,
        confidence: 0.9,
        headSha: SHA_A,
      })
      .run();
    h.service.start();
    h.bus.emit({
      type: "track.identity",
      trackId: id,
      cameraId: "fake-1",
      status: "dog",
      dogId: dog,
    });
    expect(db().select().from(behaviourSegments).get()?.dogId).toBe(dog);
    h.bus.emit({
      type: "track.identity",
      trackId: id,
      cameraId: "fake-1",
      status: "unknown",
      dogId: null,
    });
    expect(db().select().from(behaviourSegments).get()?.dogId).toBeNull();
    h.service.stop();

    h.service.setDaemon({ head: head(), embedder: true });
    h.settings.analytics.behaviour.sampleHz = 0;
    expect(h.service.status()).toMatchObject({ state: "off" });
    h.service.setDaemon({ head: head(), embedder: false });
    h.settings.analytics.behaviour.sampleHz = 2;
    expect(h.service.status()).toMatchObject({ state: "off", reason: "dd-daemon has no embedder" });
  });
});

describe("behaviour prune", () => {
  it("deletes old samples except those around a label", () => {
    const h = behaviourHarness();
    const db = h.db.db;
    const { id } = insertTrack(db, { startMs: T0 });
    const { id: other } = insertTrack(db, { startMs: T0 });
    insertSamples(db, id, T0, 20);
    insertSamples(db, other, T0, 20);
    label(db, id, T0 + 2000, T0 + 4000, "eating");
    h.now.ms = T0 + 8 * DAY;
    const deleted = h.service.prune();
    const left = db.select().from(behaviourSamples).all();
    expect(deleted + left.length).toBe(40);
    // Kept: the labelled track's samples within the label +- 4 s.
    expect(left.every((s) => s.trackId === id)).toBe(true);
    expect(left.length).toBeGreaterThan(0);
    for (const s of left) {
      expect(s.tsMs).toBeGreaterThanOrEqual(T0 + 2000 - 4000);
      expect(s.tsMs).toBeLessThan(T0 + 4000 + 4000);
    }
    // Within the retention nothing goes.
    insertSamples(db, other, T0 + 8 * DAY - 1000, 4);
    expect(h.service.prune()).toBe(0);
    h.db.sqlite.close();
  });
});

describe("behaviour export", () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir("dd-behaviour-export-");
  });
  afterEach(() => tmp.cleanup());

  it("writes labelled windows, weak labels, and refuses held-out spans", async () => {
    const h = behaviourHarness(tmp.dir);
    const db = h.db.db;
    const a = insertTrack(db, { startMs: T0, endMs: T0 + 20_000 });
    const b = insertTrack(db, { startMs: T0 + DAY, endMs: T0 + DAY + 20_000 });
    const c = insertTrack(db, { startMs: T0 + 2 * DAY, endMs: T0 + 2 * DAY + 20_000 });
    insertSamples(db, a.id, T0 + 1000, 16, { pose: true });
    insertSamples(db, b.id, T0 + DAY + 1000, 16);
    insertSamples(db, c.id, T0 + 2 * DAY + 1000, 16);
    label(db, a.id, T0, T0 + 20_000, "eating");
    // Track b: a held-out span with a label (never exported).
    label(db, b.id, T0 + DAY, T0 + DAY + 20_000, "digging");
    insertSpan(db, T0 + DAY - 1000, T0 + DAY + 30_000, { heldOut: true });
    // Track c: a caption claiming toileting (weak).
    db.insert(captions)
      .values({
        subjectKind: "track",
        subjectId: c.id,
        cameraId: "fake-1",
        startMs: T0 + 2 * DAY,
        endMs: T0 + 2 * DAY + 20_000,
        text: "The dog sniffs the lawn.",
        behaviours: JSON.stringify({ eating: 0, digging: 0.1, toileting: 0.9 }),
        dogsVisible: 1,
        model: "fake",
        modelSha256: "c".repeat(64),
        promptVersion: 1,
        latencyMs: 10,
        createdMs: T0,
      })
      .run();

    const result = await h.service.exporter.export({ includeWeak: true });
    expect(result.name).toMatch(/^behaviour-[0-9A-Za-z_-]+$/);
    expect(result.heldOutRefused).toBeGreaterThan(0);
    expect(result.userLabels).toBeGreaterThan(0);
    expect(result.weakLabels).toBeGreaterThan(0);
    expect(result.windows).toBe(result.userLabels + result.weakLabels);
    const lines = readFileSync(join(tmp.dir, result.name, "windows.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(result.windows);
    expect(lines.some((r) => r.trackId === b.id)).toBe(false);
    const user = lines.find((r) => r.trackId === a.id);
    expect(user).toMatchObject({
      windowId: `${a.id}:${user.startMs}`,
      cameraId: "fake-1",
      model: "fake",
      poseModel: "fake",
      windowSteps: 6,
      stepHz: 2,
      label: "eating",
      labelSource: "user",
      heldOut: false,
    });
    expect(user.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(user.endMs - user.startMs).toBe(3000);
    expect(user.steps.length).toBeGreaterThanOrEqual(5);
    const step = user.steps[0];
    expect(Buffer.from(step.vector, "base64").byteLength).toBe(384 * 2);
    expect(step.pose).toHaveLength(17);
    expect(step.kinematics).toHaveLength(8);
    for (let i = 1; i < user.steps.length; i++) {
      expect(user.steps[i].tMs).toBeGreaterThan(user.steps[i - 1].tMs);
    }
    const weak = lines.find((r) => r.trackId === c.id);
    // A pose-less window still carries the dataset's pose model (its steps have no pose), so
    // the trainer's one-pose-model rule accepts a file that mixes posed and pose-less windows.
    expect(weak).toMatchObject({ label: "toileting", labelSource: "vlm", poseModel: "fake" });
    expect(weak.steps.every((s: { pose: unknown }) => s.pose === null)).toBe(true);
    expect(new Set(lines.map((r) => r.poseModel))).toEqual(new Set(["fake"]));
    expect(new Set(lines.map((r) => r.model))).toEqual(new Set(["fake"]));
    if (hasUv) {
      // The real trainer loader reads this Node-written export.
      const run = spawnSync(
        "uv",
        [
          "run",
          "--project",
          TRAINER,
          "--frozen",
          "python",
          "-c",
          "import json,sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import train; " +
            "d = train.read_dataset(Path(sys.argv[2])); " +
            "print(json.dumps({'poseModel': d.pose_model, 'windows': len(d.windows)}))",
          TRAINER,
          join(tmp.dir, result.name),
        ],
        { encoding: "utf8", timeout: 240_000 },
      );
      expect(run.stderr).not.toMatch(/several models/);
      expect(run.status).toBe(0);
      const read = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
      expect(read.poseModel).toBe("fake");
      expect(read.windows).toBeGreaterThan(0);
    }

    const noWeak = await h.service.exporter.export({ includeWeak: false });
    expect(noWeak.weakLabels).toBe(0);
    expect(noWeak.name).not.toBe(result.name);
    h.db.sqlite.close();
  });
});

describe("behaviour review and evaluation", () => {
  it("without a head serves every 3 s slice of the samples, unscored, so the first labels can be made", () => {
    const h = behaviourHarness();
    const db = h.db.db;
    const seen = insertTrack(db, { startMs: T0, endMs: T0 + 60_000 });
    const held = insertTrack(db, { startMs: T0 + DAY, endMs: T0 + DAY + 60_000 });
    // 12 s of samples at 2 Hz each; a lone sample is not a window.
    insertSamples(db, seen.id, T0, 24);
    insertSamples(db, held.id, T0 + DAY, 24);
    insertSamples(db, seen.id, T0 + 40_000, 1);
    insertSpan(db, T0 + DAY - 1000, T0 + DAY + 60_000, { heldOut: true });
    label(db, seen.id, T0 - 3000, T0 + 15_000, "other");
    insertSamples(db, seen.id, T0 + 20_000, 24);

    const q = reviewQueue(h.db, { limit: 100 }, null, 0.8);
    const visible = q.items.filter((i) => i.trackId === seen.id);
    const blind = q.items.filter((i) => i.trackId === held.id);
    // 12 s from T0 + 20 s: four or five 3 s slices depending on alignment, none labelled.
    expect(visible.length).toBeGreaterThanOrEqual(4);
    expect(visible.every((i) => i.startMs >= T0 + 18_000 && i.startMs < T0 + 33_000)).toBe(true);
    for (const item of q.items) {
      expect(item.endMs - item.startMs).toBe(3000);
      expect(item.startMs % 3000).toBe(0);
      expect(item.scores).toBeNull();
    }
    expect(visible.every((i) => i.reason === "random" && !i.blind)).toBe(true);
    expect(blind.length).toBeGreaterThan(0);
    expect(blind.every((i) => i.blind && i.caption === null && i.dogId === null)).toBe(true);
    // No head never reads the windows of an old one.
    insertWindow(db, seen.id, T0 + 50_000, { eating: 0.5 });
    expect(reviewQueue(h.db, { limit: 100 }, null, 0.8).items).toHaveLength(q.items.length);
    h.db.sqlite.close();
  });

  it("serves candidates, blind inside held-out spans, and evaluates there", () => {
    const h = behaviourHarness();
    const db = h.db.db;
    const dog = insertDog(db, "Dog A");
    const seen = insertTrack(db, { startMs: T0, endMs: T0 + 60_000 });
    const held = insertTrack(db, { startMs: T0 + DAY, endMs: T0 + DAY + 60_000 });
    for (const t of [seen.id, held.id]) {
      db.insert(trackIdentities)
        .values({ trackId: t, effectiveStatus: "dog", effectiveDogId: dog })
        .onConflictDoNothing()
        .run();
    }
    insertSamples(db, held.id, T0 + DAY, 20);
    // Uncertain windows of the visible track, every second.
    for (let i = 0; i < 12; i++) insertWindow(db, seen.id, T0 + i * 1000, { eating: 0.5 });
    // Confident eating inside the held-out span.
    for (let i = 0; i < 12; i++) insertWindow(db, held.id, T0 + DAY + i * 1000, { eating: 0.95 });
    insertSpan(db, T0 + DAY - 1000, T0 + DAY + 60_000, { heldOut: true });
    // A label hides its windows from the queue.
    label(db, seen.id, T0, T0 + 3000, "other");

    const q = reviewQueue(h.db, { limit: 100 }, SHA_A, 0.8);
    const visible = q.items.filter((i) => i.trackId === seen.id);
    const blind = q.items.filter((i) => i.trackId === held.id);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.every((i) => i.reason === "uncertain" && !i.blind)).toBe(true);
    expect(visible.every((i) => i.startMs % 3000 === 0)).toBe(true);
    expect(visible.some((i) => i.startMs === T0)).toBe(false);
    expect(visible[0]).toMatchObject({ dogId: dog, scores: { eating: 0.5 } });
    expect(blind.length).toBeGreaterThan(0);
    for (const item of blind) {
      expect(item).toMatchObject({
        blind: true,
        reason: "random",
        scores: null,
        caption: null,
        dogId: null,
      });
    }
    // Box from the nearest behaviour sample.
    expect(blind[0]?.box.w).toBeCloseTo(0.2, 6);
    const page = reviewQueue(h.db, { limit: 1 }, SHA_A, 0.8);
    expect(page.items).toHaveLength(1);
    expect(page.remaining).toBe(q.items.length - 1);

    // Evaluation: the held-out track's windows against the user's labels there.
    db.insert(behaviourSegments)
      .values({
        trackId: held.id,
        dogId: dog,
        cameraId: "fake-1",
        kind: "eating",
        startMs: T0 + DAY,
        endMs: T0 + DAY + 8000,
        confidence: 0.95,
        headSha: SHA_A,
      })
      .run();
    label(db, held.id, T0 + DAY, T0 + DAY + 6000, "eating");
    label(db, held.id, T0 + DAY + 6000, T0 + DAY + 14_000, "digging");
    const ev = evaluateBehaviour(db, SHA_A, h.now.ms);
    expect(ev).toMatchObject({ headSha: SHA_A, spans: 1 });
    expect(ev.windows).toBeGreaterThan(0);
    const eating = ev.classes.find((c) => c.kind === "eating");
    const digging = ev.classes.find((c) => c.kind === "digging");
    expect(eating?.recall).toBe(1);
    expect(digging?.support).toBeGreaterThan(0);
    expect(digging?.recall).toBe(0);
    expect(evaluateBehaviour(db, null, h.now.ms)).toMatchObject({ headSha: null, windows: 0 });
    // The visible track's labelled windows are not in the evaluation.
    expect(
      db.select().from(behaviourLabels).where(eq(behaviourLabels.trackId, seen.id)).all(),
    ).toHaveLength(1);
    h.db.sqlite.close();
  });
});

describe("activity pose features", () => {
  it("stores head_down_ratio and pose_coverage on derived segments", () => {
    const h = behaviourHarness();
    const db = h.db.db;
    const { id } = insertTrack(db, { startMs: T0, endMs: T0 + 20_000 });
    insertMovingSamples(db, id, T0, 20, { speed: 0, stationary: true });
    // 10 posed behaviour samples (head down) and 10 without a pose over the same time.
    insertSamples(db, id, T0, 10, { pose: true, stepMs: 1000 });
    insertSamples(db, id, T0 + 10_000, 10, { stepMs: 1000, seed: 99 });
    expect(deriveEndedTrack(db, id, deriveSettings(defaultIdentitySettings()))).toBe(true);
    const segs = db.select().from(activitySegments).where(eq(activitySegments.trackId, id)).all();
    expect(segs.length).toBeGreaterThan(0);
    const seg = segs[0];
    expect(seg?.poseCoverage).toBeCloseTo(0.5, 1);
    expect(seg?.headDownRatio).toBe(1);
    h.db.sqlite.close();
  });
});
