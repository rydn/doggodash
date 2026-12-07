import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  cameraPoseLog,
  cameraPresets,
  cameraStreams,
  cameras,
  migrateWithBackup,
  openDb,
  pendingMigrations,
  recordingSegments,
  sessions,
  users,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;

describe("migrations", () => {
  it("migrates a fresh database with no backup", () => {
    const dir = tempDir();
    const handle = openDb(join(dir, "fresh.sqlite"));
    try {
      expect(pendingMigrations(handle)).toBeGreaterThan(0);
      const result = migrateWithBackup(handle, join(dir, "backups"));
      expect(result.applied).toBeGreaterThan(0);
      expect(result.backupFile).toBeNull();
      expect(existsSync(join(dir, "backups"))).toBe(false);
      expect(pendingMigrations(handle)).toBe(0);
    } finally {
      handle.sqlite.close();
    }
  });

  it("makes every user table STRICT", () => {
    const { handle } = migratedDb();
    const tables = handle.sqlite
      .prepare(
        "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table'",
      )
      .all() as Array<{ name: string; strict: number }>;
    // sqlite_* are internal; __drizzle_migrations is drizzle's own bookkeeping table.
    const user = tables.filter(
      (t) => !t.name.startsWith("sqlite_") && t.name !== "__drizzle_migrations",
    );
    expect(user.map((t) => t.name).sort()).toEqual(
      [
        "analytics_coverage",
        "audio_coverage",
        "audio_label_spans",
        "audio_labels",
        "audit_log",
        "bark_episodes",
        "camera_pose_log",
        "camera_presets",
        "camera_streams",
        "cameras",
        "detection_settings",
        "digest_prose",
        "dogs",
        "crop_labels",
        "events_in",
        "activity_segments",
        "identity_spans",
        "interactions",
        "track_embeddings",
        "track_identities",
        "zone_visits",
        "notifications",
        "recording_segments",
        "rollup_day",
        "rollup_dirty",
        "rollup_minute",
        "heat_grid",
        "sessions",
        "settings",
        "stream_health",
        "track_samples",
        "track_zones",
        "tracks",
        "users",
        "zones",
        // Phase 6.
        "segment_activity",
        "motion_spans",
        "behaviour_samples",
        "behaviour_windows",
        "behaviour_segments",
        "behaviour_labels",
        "vlm_jobs",
        "captions",
      ].sort(),
    );
    for (const t of user)
      expect({ name: t.name, strict: t.strict }).toEqual({ name: t.name, strict: 1 });
  });

  it("does not back up when nothing is pending", () => {
    const { handle, dir } = migratedDb();
    const again = migrateWithBackup(handle, join(dir, "backups"));
    expect(again).toEqual({ applied: 0, backupFile: null });
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });

  it("backs up an existing database before applying pending migrations", () => {
    const dir = tempDir();
    const file = join(dir, "db.sqlite");
    const handle = openDb(file);
    try {
      // A database with data but none of the migrations applied yet.
      handle.sqlite.exec("CREATE TABLE legacy (x INTEGER) STRICT; INSERT INTO legacy VALUES (42);");
      const result = migrateWithBackup(handle, join(dir, "backups"), {
        now: () => new Date(Date.UTC(2026, 11, 3, 21, 48, 5)),
      });
      expect(result.backupFile).toBe(join(dir, "backups", "pre-migrate-20261203T214805Z.sqlite"));
      expect(readdirSync(join(dir, "backups"))).toEqual(["pre-migrate-20261203T214805Z.sqlite"]);
      const copy = openDb(result.backupFile as string);
      try {
        expect(copy.sqlite.prepare("SELECT x FROM legacy").get()).toEqual({ x: 42 });
        expect(pendingMigrations(copy)).toBeGreaterThan(0); // taken before migrating
      } finally {
        copy.sqlite.close();
      }
    } finally {
      handle.sqlite.close();
    }
  });
});

describe("pragmas", () => {
  it("sets connection pragmas and incremental auto_vacuum on a new file", () => {
    const { handle } = migratedDb();
    const p = (name: string) => handle.sqlite.pragma(name, { simple: true });
    expect(p("journal_mode")).toBe("wal");
    expect(p("synchronous")).toBe(1);
    expect(p("foreign_keys")).toBe(1);
    expect(p("busy_timeout")).toBe(5000);
    expect(p("temp_store")).toBe(2);
    expect(p("auto_vacuum")).toBe(2); // INCREMENTAL
  });

  it("keeps the pragmas on reopen", () => {
    const { handle, dir } = migratedDb();
    handle.sqlite.close();
    const again = openDb(join(dir, "doggodash.sqlite"));
    try {
      expect(again.sqlite.pragma("auto_vacuum", { simple: true })).toBe(2);
      expect(again.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(again.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    } finally {
      again.sqlite.close();
    }
  });
});

function seedCamera(handle: ReturnType<typeof migratedDb>["handle"], id = "fake-1") {
  handle.db.insert(cameras).values({ id, name: id, createdMs: NOW, updatedMs: NOW }).run();
}

describe("constraints", () => {
  it("cascades camera_streams when a camera is deleted", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    handle.db
      .insert(cameraStreams)
      .values({ cameraId: "fake-1", kind: "main", go2rtcName: "fake-1_main", updatedMs: NOW })
      .run();
    handle.db.delete(cameras).where(eq(cameras.id, "fake-1")).run();
    expect(handle.db.select().from(cameraStreams).all()).toEqual([]);
  });

  it("refuses to delete a camera that still has segments", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    handle.db
      .insert(recordingSegments)
      .values({
        cameraId: "fake-1",
        streamKind: "main",
        path: "fake-1/2026-12-03/21-48-00.mp4",
        startMs: NOW,
        endMs: NOW + 60_000,
        durationMs: 60_000,
        bytes: 1,
        runId: "r1",
        createdMs: NOW,
      })
      .run();
    expect(() => handle.db.delete(cameras).where(eq(cameras.id, "fake-1")).run()).toThrow(
      /FOREIGN KEY/,
    );
  });

  it("cascades sessions and nulls pose log user when a user is deleted", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const user = handle.db
      .insert(users)
      .values({
        username: "Owner",
        passwordHash: "x",
        createdMs: NOW,
        updatedMs: NOW,
        passwordChangedMs: NOW,
      })
      .returning()
      .get();
    handle.db
      .insert(sessions)
      .values({
        id: "a".repeat(64),
        userId: user.id,
        createdMs: NOW,
        lastSeenMs: NOW,
        expiresMs: NOW + 1,
        idleExpiresMs: NOW + 1,
      })
      .run();
    handle.db
      .insert(cameraPoseLog)
      .values({
        cameraId: "fake-1",
        tsMs: NOW,
        event: "move_start",
        source: "user",
        userId: user.id,
      })
      .run();
    handle.db.delete(users).where(eq(users.id, user.id)).run();
    expect(handle.db.select().from(sessions).all()).toEqual([]);
    expect(handle.db.select().from(cameraPoseLog).get()?.userId).toBeNull();
  });

  it("rejects bad enum values, bad booleans and end before start", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const insertRaw = (sql: string) => () => handle.sqlite.prepare(sql).run();
    expect(
      insertRaw(
        "INSERT INTO camera_streams (camera_id, kind, go2rtc_name, updated_ms) VALUES ('fake-1', 'hd', 'x', 0)",
      ),
    ).toThrow(/CHECK/);
    expect(insertRaw("UPDATE cameras SET enabled = 2")).toThrow(/CHECK/);
    expect(
      insertRaw(
        "INSERT INTO recording_segments (camera_id, stream_kind, path, start_ms, end_ms, duration_ms, bytes, run_id, created_ms) VALUES ('fake-1', 'main', 'p', 10, 5, 0, 0, 'r', 0)",
      ),
    ).toThrow(/CHECK/);
    // STRICT: wrong storage class is refused instead of coerced.
    expect(insertRaw("UPDATE cameras SET sort_order = 'first'")).toThrow(/cannot store TEXT/);
  });

  it("stores booleans as 0/1", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    expect(handle.sqlite.prepare("SELECT enabled FROM cameras").get()).toEqual({ enabled: 1 });
    expect(handle.db.select().from(cameras).get()?.enabled).toBe(true);
  });

  it("treats usernames case-insensitively", () => {
    const { handle } = migratedDb();
    const row = { passwordHash: "x", createdMs: NOW, updatedMs: NOW, passwordChangedMs: NOW };
    handle.db
      .insert(users)
      .values({ username: "Owner", ...row })
      .run();
    expect(() =>
      handle.db
        .insert(users)
        .values({ username: "owner", ...row })
        .run(),
    ).toThrow(/UNIQUE/);
    expect(handle.db.select().from(users).where(eq(users.username, "OWNER")).get()?.username).toBe(
      "Owner",
    );
  });

  it("allows reusing a preset token once the old preset is soft-deleted", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const preset = {
      cameraId: "fake-1",
      onvifToken: "1",
      name: "Lawn",
      createdMs: NOW,
      updatedMs: NOW,
    };
    handle.db.insert(cameraPresets).values(preset).run();
    expect(() => handle.db.insert(cameraPresets).values(preset).run()).toThrow(/UNIQUE/);
    handle.db.update(cameraPresets).set({ deletedMs: NOW }).run();
    handle.db.insert(cameraPresets).values(preset).run();
    expect(handle.db.select().from(cameraPresets).all()).toHaveLength(2);
  });
});
