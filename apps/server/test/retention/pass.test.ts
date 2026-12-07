import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, type DbHandle, streamHealth } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUDIT_ACTION,
  type PassInput,
  removeEmptyDayDirs,
  runRetentionPass,
  segmentFilePath,
} from "../../src/retention/pass.js";
import { GIB, type StatfsFn, utcDay } from "../../src/retention/usage.js";
import { memoryDb, silentLogger, tempDir } from "../helpers.js";
import {
  addSegment,
  DAY,
  fakeVolume,
  insertCamera,
  MIN,
  roomyVolume,
  segmentIds,
} from "./helpers.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const CUTOFF = NOW - 14 * DAY;
/** Guard off: no free-space minimum. */
const AGE_ONLY = { retentionDays: 14, minFreeGib: 0, minFreePercent: 0 };

describe("retention pass", () => {
  let handle: DbHandle;
  let dir: string;
  let recDir: string;
  let cleanup: () => void;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-retention-"));
    recDir = join(dir, "recordings");
    mkdirSync(recDir);
    handle = memoryDb();
    insertCamera(handle.db, "fake-1");
    insertCamera(handle.db, "fake-2");
  });
  afterEach(() => {
    handle.sqlite.close();
    cleanup();
  });

  const pass = (overrides: Partial<PassInput> = {}) =>
    runRetentionPass({
      db: handle,
      recordingsDir: recDir,
      nowMs: NOW,
      settings: AGE_ONLY,
      openFiles: new Set(),
      statfs: roomyVolume,
      guardMinAgeMs: 0,
      log: silentLogger(),
      ...overrides,
    });

  const seg = (spec: Parameters<typeof addSegment>[2]) => addSegment(handle.db, recDir, spec);

  const auditRows = () =>
    handle.db
      .select()
      .from(auditLog)
      .all()
      .filter((r) => r.action === AUDIT_ACTION);

  describe("age", () => {
    it("deletes segments that ended before now - retention_days unless retain_until_ms > now", async () => {
      const expired = seg({ startMs: CUTOFF - DAY });
      const kept = seg({ cameraId: "fake-2", startMs: CUTOFF - DAY, retainUntilMs: NOW + DAY });
      const lapsed = seg({ startMs: CUTOFF - DAY + MIN, retainUntilMs: NOW - 1 });
      const missing = seg({ cameraId: "fake-2", startMs: CUTOFF - DAY + MIN, file: false });
      const atCutoff = seg({ startMs: CUTOFF - MIN }); // ends exactly at the cutoff: kept
      const recent = seg({ startMs: NOW - 13 * DAY });

      const result = await pass();

      expect(segmentIds(handle.db)).toEqual([kept.id, atCutoff.id, recent.id]);
      for (const s of [expired, lapsed]) expect(existsSync(s.abs)).toBe(false);
      for (const s of [kept, atCutoff, recent]) expect(existsSync(s.abs)).toBe(true);
      expect(missing.id).toBeGreaterThan(0);
      expect(result).toMatchObject({
        ageDeleted: 3, // expired, lapsed and the row whose file was already gone
        guardDeleted: 0,
        freedBytes: 2000,
        failed: 0,
        guard: "ok",
      });
    });

    it("writes one audit row per pass with counts and bytes, none when nothing happened", async () => {
      for (let i = 0; i < 5; i++) seg({ startMs: CUTOFF - DAY + i * MIN });
      await pass();
      const rows = auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.actor).toBe("system");
      expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({
        ageDeleted: 5,
        guardDeleted: 0,
        freedBytes: 5000,
      });
      await pass();
      expect(auditRows()).toHaveLength(1);
    });

    it("pages through batches without stalling on protected rows", async () => {
      const protectedIds = [0, 1, 2].map(
        (i) => seg({ startMs: CUTOFF - DAY + i * MIN, retainUntilMs: NOW + DAY }).id,
      );
      for (let i = 3; i < 9; i++) seg({ startMs: CUTOFF - DAY + i * MIN });
      const result = await pass({ batchSize: 2 });
      expect(result.ageDeleted).toBe(6);
      expect(segmentIds(handle.db)).toEqual(protectedIds);
    });

    it("asks the retention policy which segments to keep", async () => {
      const a = seg({ startMs: CUTOFF - DAY });
      const b = seg({ startMs: CUTOFF - DAY + MIN });
      const isProtected = vi.fn((s: { id: number }) => s.id === a.id);
      await pass({ policy: { isProtected } });
      expect(segmentIds(handle.db)).toEqual([a.id]);
      expect(isProtected).toHaveBeenCalledWith(expect.objectContaining({ id: b.id }), NOW);
    });

    it("keeps rows whose file could not be deleted, for the next pass", async () => {
      if (process.getuid?.() === 0) return; // root ignores the permission
      const s = seg({ startMs: CUTOFF - DAY });
      const dayDir = join(recDir, "fake-1", utcDay(CUTOFF - DAY));
      chmodSync(dayDir, 0o555);
      try {
        const result = await pass();
        expect(result).toMatchObject({ ageDeleted: 0, failed: 1 });
        expect(segmentIds(handle.db)).toEqual([s.id]);
        expect(auditRows()).toHaveLength(1);
      } finally {
        chmodSync(dayDir, 0o755);
      }
      expect((await pass()).ageDeleted).toBe(1);
    });

    it("never touches a path outside the recordings dir", async () => {
      const outside = join(dir, "evil.mp4");
      writeFileSync(outside, "x");
      const s = seg({ startMs: CUTOFF - DAY, path: "../evil.mp4", file: false });
      expect(segmentFilePath(recDir, "../evil.mp4")).toBeNull();
      expect(segmentFilePath(recDir, "_quarantine/fake-1/2026-01-01/00-00-00.mp4")).toBeNull();
      expect(segmentFilePath(recDir, "fake-1/2026-01-01/00-00-00.mp4")).toBe(
        join(recDir, "fake-1/2026-01-01/00-00-00.mp4"),
      );
      const result = await pass();
      expect(existsSync(outside)).toBe(true);
      expect(result.failed).toBe(1);
      expect(segmentIds(handle.db)).toEqual([s.id]);
    });

    it("asks which segments clip exports read for every row, not once per pass (review R5)", async () => {
      const first = seg({ startMs: CUTOFF - DAY });
      const second = seg({ startMs: CUTOFF - DAY + MIN });
      const third = seg({ startMs: CUTOFF - DAY + 2 * MIN });
      // An export of the second segment is queued once the pass unlinked the first file.
      const inUse = () => new Set(existsSync(first.abs) ? [] : [second.id]);
      const result = await pass({ inUse });
      expect(result.ageDeleted).toBe(2);
      expect(result.skippedInUse).toBe(1);
      expect(existsSync(second.abs)).toBe(true);
      expect(existsSync(third.abs)).toBe(false);
      expect(segmentIds(handle.db)).toEqual([second.id]);
    });

    it("re-checks the clip exports right before the unlink", async () => {
      const s = seg({ startMs: CUTOFF - DAY });
      // Not in use when the row is picked, in use by the time its file would be unlinked.
      let calls = 0;
      const result = await pass({ inUse: () => new Set(++calls > 1 ? [s.id] : []) });
      expect(result.ageDeleted).toBe(0);
      expect(result.skippedInUse).toBe(1);
      expect(existsSync(s.abs)).toBe(true);
    });
  });

  describe("free-space guard", () => {
    /** Ten 1000-byte segments, fake-1 and fake-2 alternating a minute apart, all recent. */
    const interleaved = () =>
      Array.from({ length: 10 }, (_, i) =>
        seg({ cameraId: i % 2 === 0 ? "fake-1" : "fake-2", startMs: NOW - DAY + i * MIN }),
      );
    // 5 % of 100 kB = 5000 B threshold; target = threshold + 2000 B hysteresis.
    const GUARD = { retentionDays: 14, minFreeGib: 0, minFreePercent: 5 };

    it("deletes the oldest footage of every camera until free >= threshold + hysteresis", async () => {
      const segs = interleaved();
      // 100 kB volume, 87 kB used elsewhere, 10 kB footage: 3000 B free, 4000 B to free.
      const statfs = fakeVolume(recDir, 100_000, 87_000);
      const result = await pass({ settings: GUARD, statfs, hysteresisBytes: 2000 });

      expect(result).toMatchObject({
        guard: "freed",
        ageDeleted: 0,
        guardDeleted: 4,
        guardDeletedYoung: 4,
        freedBytes: 4000,
        thresholdBytes: 5000,
        space: { totalBytes: 100_000, freeBytes: 7000 },
      });
      expect(segmentIds(handle.db)).toEqual(segs.slice(4).map((s) => s.id));
      for (const s of segs.slice(0, 4)) expect(existsSync(s.abs)).toBe(false);

      // Above the threshold now: the next pass leaves everything alone (hysteresis).
      const again = await pass({ settings: GUARD, statfs, hysteresisBytes: 2000 });
      expect(again).toMatchObject({ guard: "ok", guardDeleted: 0 });
    });

    it("uses min_free_gib when it is larger than the percentage", async () => {
      interleaved();
      // 8192 B absolute minimum beats 5 % (5000 B); 3000 B free -> 7192 B to free at 2000 B
      // hysteresis, so 8 segments go.
      const settings = { ...GUARD, minFreeGib: 8192 / GIB };
      const statfs = fakeVolume(recDir, 100_000, 87_000);
      const result = await pass({ settings, statfs, hysteresisBytes: 2000 });
      expect(result).toMatchObject({ thresholdBytes: 8192, guardDeleted: 8 });
    });

    it("trusts the bytes it unlinked when statfs lags (snapshots) instead of deleting everything", async () => {
      interleaved();
      const stuck: StatfsFn = async () => ({ totalBytes: 100_000, freeBytes: 3000 });
      const result = await pass({ settings: GUARD, statfs: stuck, hysteresisBytes: 2000 });
      expect(result).toMatchObject({ guard: "freed", guardDeleted: 4 });
      expect(segmentIds(handle.db)).toHaveLength(6);
    });

    it("re-reads statfs between batches and stops once the volume reports enough", async () => {
      interleaved();
      let calls = 0;
      // Someone else frees space after the first batch.
      const statfs: StatfsFn = async () => {
        calls += 1;
        return { totalBytes: 100_000, freeBytes: calls === 1 ? 0 : 50_000 };
      };
      const result = await pass({ settings: GUARD, statfs, hysteresisBytes: 2000, batchSize: 2 });
      expect(result.guardDeleted).toBe(2);
    });

    it("ignores protection and age, counts young deletions, deletes expired footage first", async () => {
      const old = seg({ startMs: CUTOFF - DAY, retainUntilMs: NOW + DAY });
      const young = interleaved();
      const statfs = fakeVolume(recDir, 100_000, 88_000); // 11 kB footage, 1000 B free
      const result = await pass({ settings: GUARD, statfs, hysteresisBytes: 2000 });
      // The protected old segment is not expired-deleted (age), but the guard takes it first.
      expect(result).toMatchObject({ ageDeleted: 0, guardDeleted: 6, guardDeletedYoung: 5 });
      expect(segmentIds(handle.db)).toEqual(young.slice(5).map((s) => s.id));
      expect(existsSync(old.abs)).toBe(false);
    });

    it("never deletes the file ffmpeg is writing, and reports 'short' when out of footage", async () => {
      const segs = interleaved();
      const open = segs[0];
      if (!open) throw new Error("no segment");
      // 5000 B free, 20 % threshold (20 kB): even deleting all footage cannot reach the target.
      const statfs = fakeVolume(recDir, 100_000, 85_000);
      const result = await pass({
        settings: { ...GUARD, minFreePercent: 20 },
        statfs,
        hysteresisBytes: 2000,
        openFiles: new Set([open.abs]),
      });
      expect(result).toMatchObject({ guard: "short", guardDeleted: 9, skippedOpen: 1 });
      expect(segmentIds(handle.db)).toEqual([open.id]);
      expect(existsSync(open.abs)).toBe(true);
      expect(auditRows()).toHaveLength(1);
    });

    it("soak-1: an unreachable threshold never deletes footage newer than the floor", async () => {
      const segs = interleaved(); // all within the last 24 h
      const old = seg({ startMs: NOW - 3 * DAY });
      // Tiny volume, threshold far above what it could free: 10 % of 100 kB = 10 kB, 3 kB free.
      const statfs = fakeVolume(recDir, 100_000, 87_000);
      const result = await pass({
        settings: { retentionDays: 14, minFreeGib: 0, minFreePercent: 50 },
        statfs,
        guardMinAgeMs: DAY,
      });
      expect(result.guard).toBe("short");
      // Only the footage older than 24 h went; everything newer survives.
      expect(segmentIds(handle.db)).toEqual(segs.map((s) => s.id));
      expect(existsSync(old.abs)).toBe(false);
      for (const s of segs) expect(existsSync(s.abs)).toBe(true);
      // Every later pass keeps it that way.
      const again = await pass({
        settings: { retentionDays: 14, minFreeGib: 0, minFreePercent: 50 },
        statfs,
        guardMinAgeMs: DAY,
      });
      expect(again).toMatchObject({ guard: "short", guardDeleted: 0 });
      expect(segmentIds(handle.db)).toHaveLength(10);
    });

    it("a threshold larger than the volume deletes nothing", async () => {
      const segs = interleaved();
      // 100 GiB volume, 5 GiB free, 200 GiB threshold.
      const statfs: StatfsFn = async () => ({ totalBytes: 100 * GIB, freeBytes: 5 * GIB });
      const result = await pass({
        settings: { retentionDays: 14, minFreeGib: 200, minFreePercent: 0 },
        statfs,
      });
      expect(result).toMatchObject({ guard: "impossible", guardDeleted: 0 });
      expect(segmentIds(handle.db)).toEqual(segs.map((s) => s.id));
    });

    it("never deletes the open file through age deletion either", async () => {
      const open = seg({ startMs: CUTOFF - DAY });
      const result = await pass({ openFiles: new Set([open.abs]) });
      expect(result).toMatchObject({ ageDeleted: 0, skippedOpen: 1 });
      expect(existsSync(open.abs)).toBe(true);
    });

    it("does nothing when statfs fails", async () => {
      interleaved();
      const broken: StatfsFn = async () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      };
      const result = await pass({ settings: GUARD, statfs: broken });
      expect(result).toMatchObject({ guard: "unknown", guardDeleted: 0, space: null });
      expect(segmentIds(handle.db)).toHaveLength(10);
    });
  });

  describe("housekeeping", () => {
    it("removes empty day dirs older than yesterday, never today's or tomorrow's", async () => {
      const days = {
        old: utcDay(NOW - 20 * DAY),
        dsStore: utcDay(NOW - 19 * DAY),
        withFile: utcDay(NOW - 18 * DAY),
        twoDaysAgo: utcDay(NOW - 2 * DAY),
        yesterday: utcDay(NOW - DAY),
        today: utcDay(NOW),
        tomorrow: utcDay(NOW + DAY),
      };
      for (const day of Object.values(days))
        mkdirSync(join(recDir, "fake-1", day), { recursive: true });
      writeFileSync(join(recDir, "fake-1", days.dsStore, ".DS_Store"), "x");
      writeFileSync(join(recDir, "fake-1", days.withFile, "notes.txt"), "x");
      mkdirSync(join(recDir, "_quarantine", days.old), { recursive: true });
      mkdirSync(join(recDir, "fake-2", "not-a-day"), { recursive: true });

      expect(await removeEmptyDayDirs(recDir, NOW)).toBe(3);
      const exists = (cam: string, d: string) => existsSync(join(recDir, cam, d));
      expect(exists("fake-1", days.old)).toBe(false);
      expect(exists("fake-1", days.dsStore)).toBe(false);
      expect(exists("fake-1", days.twoDaysAgo)).toBe(false);
      for (const d of [days.withFile, days.yesterday, days.today, days.tomorrow]) {
        expect(exists("fake-1", d)).toBe(true);
      }
      expect(exists("_quarantine", days.old)).toBe(true);
      expect(exists("fake-2", "not-a-day")).toBe(true);
      expect(await removeEmptyDayDirs(join(dir, "missing"), NOW)).toBe(0);
    });

    it("removes the day dirs it emptied in the same pass", async () => {
      const s = seg({ startMs: CUTOFF - DAY });
      const result = await pass();
      expect(result.dirsRemoved).toBe(1);
      expect(existsSync(join(recDir, "fake-1"))).toBe(true);
      expect(existsSync(join(s.abs, ".."))).toBe(false);
    });

    it("deletes stream_health rows older than 90 days", async () => {
      const row = (minuteMs: number) => ({
        cameraId: "fake-1",
        streamKind: "main" as const,
        minuteMs,
        state: "online" as const,
      });
      handle.db
        .insert(streamHealth)
        .values([row(NOW - 91 * DAY), row(NOW - 89 * DAY)])
        .run();
      const result = await pass();
      expect(result.healthRowsDeleted).toBe(1);
      expect(
        handle.db
          .select()
          .from(streamHealth)
          .all()
          .map((r) => r.minuteMs),
      ).toEqual([NOW - 89 * DAY]);
    });

    it("deletes old stream_health rows in batches of 2000", async () => {
      const old = NOW - 100 * DAY;
      const rows = Array.from({ length: 3000 }, (_, i) => ({
        cameraId: i % 2 === 0 ? "fake-1" : "fake-2",
        streamKind: "main" as const,
        minuteMs: old + Math.floor(i / 2) * MIN,
        state: "online" as const,
      }));
      for (let i = 0; i < rows.length; i += 500) {
        handle.db
          .insert(streamHealth)
          .values(rows.slice(i, i + 500))
          .run();
      }
      handle.db
        .insert(streamHealth)
        .values({ cameraId: "fake-1", streamKind: "sub", minuteMs: NOW - DAY, state: "online" })
        .run();
      // Count the DELETE statement's runs (one per batch).
      const prepare = handle.sqlite.prepare.bind(handle.sqlite);
      const runs: number[] = [];
      vi.spyOn(handle.sqlite, "prepare").mockImplementation(((source: string) => {
        const stmt = prepare(source);
        if (!source.includes("DELETE FROM stream_health")) return stmt;
        const run = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          const info = run(...args);
          runs.push(info.changes);
          return info;
        }) as typeof stmt.run;
        return stmt;
      }) as typeof handle.sqlite.prepare);

      const result = await pass();
      expect(result.healthRowsDeleted).toBe(3000);
      expect(runs).toEqual([2000, 1000]);
      expect(handle.db.select().from(streamHealth).all()).toHaveLength(1);
    });

    it("returns freed database pages with PRAGMA incremental_vacuum(500)", async () => {
      expect(handle.sqlite.pragma("auto_vacuum", { simple: true })).toBe(2);
      for (let i = 0; i < 3000; i++) {
        seg({ startMs: CUTOFF - 2 * DAY + i * 1000, durationMs: 1000, file: false });
      }
      const exec = vi.spyOn(handle.sqlite, "exec");
      const result = await pass();
      expect(result.ageDeleted).toBe(3000);
      expect(exec).toHaveBeenCalledWith("PRAGMA incremental_vacuum(500)");
      expect(handle.sqlite.pragma("freelist_count", { simple: true })).toBe(0);
    });
  });

  it("leaves a missing recordings dir alone", async () => {
    rmSync(recDir, { recursive: true });
    const result = await pass();
    expect(result.dirsRemoved).toBe(0);
  });
});
