import { auditLog, behaviourSegments } from "@doggodash/db";
import {
  behaviourEvaluationSchema,
  behaviourExportResultSchema,
  behaviourLabelListSchema,
  behaviourLabelSchema,
  behaviourReviewListSchema,
  behaviourSegmentListSchema,
  behaviourStatusSchema,
} from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertTrack } from "../analytics/tracks-fixture.js";
import type { AudioApp } from "../audio/fixtures.js";
import { insertSpan } from "../identity/fixture.js";
import { identityApp, T0 } from "../identity/routes-fixture.js";
import { SHA_A } from "./fixture.js";

const DAY = 86_400_000;

describe("behaviour routes", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await identityApp();
  });
  afterEach(async () => {
    await t.close();
  });
  const db = () => t.services.db.db;

  it("creates, lists, patches and deletes labels with audit rows", async () => {
    const track = insertTrack(db(), { startMs: T0, endMs: T0 + 60_000 });
    const other = insertTrack(db(), { cameraId: "fake-2", startMs: T0 });
    const created = await t.send("POST", "/api/behaviour/labels", {
      cameraId: "fake-1",
      trackId: track.id,
      startMs: T0 + 1000,
      endMs: T0 + 5000,
      label: "eating",
    });
    expect(created.statusCode).toBe(201);
    const label = behaviourLabelSchema.parse(created.json());
    expect(label).toMatchObject({ trackId: track.id, label: "eating", source: "user" });

    expect(
      (
        await t.send("POST", "/api/behaviour/labels", {
          cameraId: "fake-1",
          trackId: other.id,
          startMs: T0,
          endMs: T0 + 1000,
          label: "digging",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await t.send("POST", "/api/behaviour/labels", {
          cameraId: "nope",
          startMs: T0,
          endMs: T0 + 1000,
          label: "digging",
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await t.send("POST", "/api/behaviour/labels", {
          cameraId: "fake-1",
          startMs: T0,
          endMs: T0 + 11 * 60_000,
          label: "digging",
        })
      ).statusCode,
    ).toBe(400);

    const list = await t.get(`/api/behaviour/labels?from=${T0}&to=${T0 + DAY}&cameraId=fake-1`);
    expect(behaviourLabelListSchema.parse(list.json()).map((l) => l.id)).toEqual([label.id]);

    const patched = await t.send("PATCH", `/api/behaviour/labels/${label.id}`, {
      label: "digging",
      endMs: T0 + 6000,
    });
    expect(patched.statusCode).toBe(200);
    expect(behaviourLabelSchema.parse(patched.json())).toMatchObject({
      label: "digging",
      endMs: T0 + 6000,
    });
    expect(
      (await t.send("PATCH", `/api/behaviour/labels/${label.id}`, { endMs: T0 + 1000 })).statusCode,
    ).toBe(400);
    expect(
      (await t.send("PATCH", "/api/behaviour/labels/999", { label: "other" })).statusCode,
    ).toBe(404);
    expect((await t.send("DELETE", `/api/behaviour/labels/${label.id}`)).statusCode).toBe(204);
    expect((await t.send("DELETE", `/api/behaviour/labels/${label.id}`)).statusCode).toBe(404);
    const actions = db()
      .select({ action: auditLog.action })
      .from(auditLog)
      .all()
      .map((r) => r.action)
      .filter((a) => a.startsWith("behaviour."))
      .sort();
    expect(actions).toEqual([
      "behaviour.label",
      "behaviour.label.delete",
      "behaviour.label.update",
    ]);
  });

  it("never shows segments inside a held-out span; serves status, review, evaluation, export", async () => {
    const visible = insertTrack(db(), { startMs: T0, endMs: T0 + 60_000 });
    const held = insertTrack(db(), { startMs: T0 + DAY, endMs: T0 + DAY + 60_000 });
    for (const [trackId, startMs] of [
      [visible.id, T0],
      [held.id, T0 + DAY],
    ] as const) {
      db()
        .insert(behaviourSegments)
        .values({
          trackId,
          dogId: null,
          cameraId: "fake-1",
          kind: "digging",
          startMs,
          endMs: startMs + 5000,
          confidence: 0.8,
          headSha: SHA_A,
        })
        .run();
    }
    insertSpan(db(), T0 + DAY - 1000, T0 + DAY + 60_000, { heldOut: true });
    const segs = await t.get(`/api/behaviour/segments?from=${T0 - 1000}&to=${T0 + 2 * DAY}`);
    expect(segs.statusCode).toBe(200);
    expect(behaviourSegmentListSchema.parse(segs.json()).map((s) => s.trackId)).toEqual([
      visible.id,
    ]);
    const detail = await t.get(`/api/analytics/tracks/${held.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().behaviours).toEqual([]);
    const shown = await t.get(`/api/analytics/tracks/${visible.id}`);
    expect(shown.json().behaviours).toMatchObject([{ kind: "digging", trackId: visible.id }]);

    const status = await t.get("/api/behaviour/status");
    expect(status.statusCode).toBe(200);
    behaviourStatusSchema.parse(status.json());
    const review = await t.get("/api/behaviour/review?limit=5");
    expect(behaviourReviewListSchema.parse(review.json())).toEqual({ items: [], remaining: 0 });
    const evaluation = await t.get("/api/behaviour/evaluation");
    expect(behaviourEvaluationSchema.parse(evaluation.json())).toMatchObject({ windows: 0 });
    const exported = await t.send("POST", "/api/behaviour/export", {});
    expect(exported.statusCode).toBe(200);
    expect(behaviourExportResultSchema.parse(exported.json())).toMatchObject({ windows: 0 });
  });
});
