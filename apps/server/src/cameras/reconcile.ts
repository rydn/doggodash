import { cameraStreams, cameras, type Db } from "@doggodash/db";
import type { CameraConfig } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { streamName } from "../go2rtc/index.js";

export interface ReconcileResult {
  /** New in cameras.local.yaml: row inserted (enabled, sort order = position in the file). */
  added: string[];
  /** Back in the file after having been archived. */
  restored: string[];
  /** Gone from the file: archived_ms set; the row and its footage stay until retention. */
  archived: string[];
}

/**
 * Bring the cameras table in line with cameras.local.yaml. The yaml decides which cameras exist;
 * name, enabled and sort order belong to the database after the first insert (PATCH
 * /api/cameras/:cameraId), so they are not overwritten. Every listed camera gets its main and
 * sub camera_streams rows.
 */
export function reconcileCameras(db: Db, config: CameraConfig, nowMs: number): ReconcileResult {
  const result: ReconcileResult = { added: [], restored: [], archived: [] };
  db.transaction((tx) => {
    const existing = new Map(
      tx
        .select()
        .from(cameras)
        .all()
        .map((row) => [row.id, row]),
    );
    const listed = new Set<string>();
    config.cameras.forEach((cam, index) => {
      listed.add(cam.id);
      const row = existing.get(cam.id);
      if (!row) {
        tx.insert(cameras)
          .values({
            id: cam.id,
            name: cam.name,
            enabled: true,
            sortOrder: index,
            createdMs: nowMs,
            updatedMs: nowMs,
          })
          .run();
        result.added.push(cam.id);
      } else if (row.archivedMs !== null) {
        tx.update(cameras).set({ archivedMs: null, updatedMs: nowMs }).where(eqId(cam.id)).run();
        result.restored.push(cam.id);
      }
      for (const kind of ["main", "sub"] as const) {
        tx.insert(cameraStreams)
          .values({
            cameraId: cam.id,
            kind,
            go2rtcName: streamName(cam.id, kind),
            updatedMs: nowMs,
          })
          .onConflictDoNothing()
          .run();
      }
    });
    for (const row of existing.values()) {
      if (!listed.has(row.id) && row.archivedMs === null) {
        tx.update(cameras).set({ archivedMs: nowMs, updatedMs: nowMs }).where(eqId(row.id)).run();
        result.archived.push(row.id);
      }
    }
  });
  return result;
}

function eqId(id: string) {
  return eq(cameras.id, id);
}
