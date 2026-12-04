import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog } from "@doggodash/db";
import { identityExportResultSchema } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertTrack } from "../analytics/tracks-fixture.js";
import type { AudioApp } from "../audio/fixtures.js";
import {
  identityApp,
  insertDog,
  insertEmbedding,
  insertSpan,
  labelCrop,
  near,
  T0,
} from "./routes-fixture.js";

const H = 3_600_000;

describe("identity dataset export", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await identityApp();
  });
  afterEach(async () => {
    await t.close();
  });
  const db = () => t.services.db.db;
  const exportsDir = () => t.services.paths.exportsDir;
  const exported = () => (existsSync(exportsDir()) ? readdirSync(exportsDir()) : []);
  const audits = () =>
    db().select().from(auditLog).where(eq(auditLog.action, "identity.export")).all();

  it("refuses any selection that touches a held-out span, before writing or auditing", async () => {
    const held = insertSpan(db(), {
      startMs: T0,
      endMs: T0 + H,
      heldOut: true,
      cameraId: "fake-1",
    });
    const overlapping = insertSpan(db(), { startMs: T0 + H / 2, endMs: T0 + 2 * H });
    const otherCamera = insertSpan(db(), {
      startMs: T0,
      endMs: T0 + H,
      cameraId: "fake-2",
    });
    const tr = insertTrack(db(), { startMs: T0 });
    insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 1 }, t.services.paths.cropsDir);

    const post = (body: object) => t.send("POST", "/api/identity/export", body);
    for (const body of [
      { spanIds: [held] },
      { spanIds: [otherCamera, held] },
      { spanIds: [overlapping] },
      { from: T0 - H, to: T0 + 1 },
    ]) {
      const res = await post(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe("held_out_span");
    }
    expect(exported()).toEqual([]);
    expect(audits()).toHaveLength(0);
    // The held-out span is on fake-1 only: fake-2's span exports.
    const ok = await post({ spanIds: [otherCamera] });
    expect(ok.statusCode).toBe(201);
    expect(identityExportResultSchema.parse(ok.json())).toMatchObject({ crops: 0, labelled: 0 });
    expect((await post({ spanIds: [999] })).statusCode).toBe(404);
    expect((await post({ from: T0 })).statusCode).toBe(400);
  });

  it("writes embeddings.jsonl and crops for the selection, model by model", async () => {
    const dog = insertDog(db(), "Alpha");
    const span = insertSpan(db(), { startMs: T0, endMs: T0 + H });
    const tr = insertTrack(db(), { startMs: T0 });
    const v = near(3);
    const a = insertEmbedding(
      db(),
      { trackId: tr.id, tsMs: T0 + 1, vector: v, crop: true },
      t.services.paths.cropsDir,
    );
    const b = insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 2 });
    // Outside the span, and an older model: neither is exported.
    insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 2 * H });
    insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 3, model: "dinov2-s:0123456789ab" });
    insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 4 }); // newest: model "fake" is current
    labelCrop(db(), a.id, "dog", dog);

    const res = await t.send("POST", "/api/identity/export", { spanIds: [span] });
    expect(res.statusCode).toBe(201);
    const result = identityExportResultSchema.parse(res.json());
    expect(result.path).toMatch(/^exports\/identity-dataset-\d{8}T\d{6}Z$/);
    expect(result).toMatchObject({ crops: 3, labelled: 1 });
    const dir = join(t.services.paths.dataDir, result.path);
    const rows = readFileSync(join(dir, "embeddings.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows.map((r) => r.embeddingId)).toEqual([a.id, b.id, b.id + 3]);
    expect(rows[0]).toMatchObject({
      trackId: tr.id,
      model: "fake",
      lighting: "day",
      identityLabel: "dog",
      dogId: dog,
      postureLabel: null,
      crop: `crops/${a.id}.jpg`,
      heldOut: false,
    });
    const raw = new Uint8Array(Buffer.from(rows[0].vector, "base64"));
    expect(Array.from(new Float32Array(raw.buffer))).toEqual(Array.from(v));
    expect(rows[1]).toMatchObject({ identityLabel: null, crop: null });
    expect(readdirSync(join(dir, "crops"))).toEqual([`${a.id}.jpg`]);
    expect(existsSync(`${dir}.part`)).toBe(false);
    const rowsAudit = audits();
    expect(rowsAudit).toHaveLength(1);
    expect(JSON.parse(rowsAudit[0]?.detail ?? "{}")).toMatchObject({ spans: 1, crops: 3 });

    // Same second: a second export gets its own directory.
    const again = identityExportResultSchema.parse(
      (await t.send("POST", "/api/identity/export", { from: T0, to: T0 + H })).json(),
    );
    expect(again.path).not.toBe(result.path);
    expect(again.crops).toBe(3);
  });
});
