import { cameraStreams, cameras } from "@doggodash/db";
import { parseCameraConfig } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { memoryDb, TEST_CAMERAS_YAML } from "../helpers.js";

const ONE_CAMERA = `version: 1
cameras:
  - id: fake-2
    name: Renamed in yaml
    host: 127.0.0.1
    rtsp: { username: u, password: p }
    onvif: { port: 12021 }
`;

describe("reconcileCameras", () => {
  it("inserts new cameras with streams, in file order", () => {
    const { db } = memoryDb();
    const result = reconcileCameras(db, parseCameraConfig(TEST_CAMERAS_YAML), 1000);
    expect(result).toEqual({ added: ["fake-1", "fake-2"], restored: [], archived: [] });
    const rows = db.select().from(cameras).all();
    expect(rows.map((r) => [r.id, r.name, r.enabled, r.sortOrder, r.archivedMs])).toEqual([
      ["fake-1", "Fake 1", true, 0, null],
      ["fake-2", "Fake 2", true, 1, null],
    ]);
    const streams = db.select().from(cameraStreams).all();
    expect(streams.map((s) => s.go2rtcName).sort()).toEqual([
      "fake-1_main",
      "fake-1_sub",
      "fake-2_main",
      "fake-2_sub",
    ]);
  });

  it("is idempotent and keeps database-owned fields", () => {
    const { db } = memoryDb();
    const config = parseCameraConfig(TEST_CAMERAS_YAML);
    reconcileCameras(db, config, 1000);
    db.update(cameras)
      .set({ name: "Garden", enabled: false })
      .where(eq(cameras.id, "fake-1"))
      .run();
    expect(reconcileCameras(db, config, 2000)).toEqual({ added: [], restored: [], archived: [] });
    const row = db.select().from(cameras).where(eq(cameras.id, "fake-1")).get();
    expect(row).toMatchObject({ name: "Garden", enabled: false, updatedMs: 1000 });
    expect(db.select().from(cameraStreams).all()).toHaveLength(4);
  });

  it("archives cameras that left the file and restores them when they return", () => {
    const { db } = memoryDb();
    const two = parseCameraConfig(TEST_CAMERAS_YAML);
    reconcileCameras(db, two, 1000);
    expect(reconcileCameras(db, parseCameraConfig(ONE_CAMERA), 2000)).toEqual({
      added: [],
      restored: [],
      archived: ["fake-1"],
    });
    const archived = db.select().from(cameras).where(eq(cameras.id, "fake-1")).get();
    expect(archived?.archivedMs).toBe(2000);
    expect(db.select().from(cameras).where(eq(cameras.id, "fake-2")).get()?.name).toBe("Fake 2");
    // Archiving again is a no-op.
    expect(reconcileCameras(db, parseCameraConfig(ONE_CAMERA), 3000).archived).toEqual([]);
    expect(reconcileCameras(db, two, 4000)).toEqual({
      added: [],
      restored: ["fake-1"],
      archived: [],
    });
    expect(db.select().from(cameras).where(eq(cameras.id, "fake-1")).get()?.archivedMs).toBeNull();
  });
});
