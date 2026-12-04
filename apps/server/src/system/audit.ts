import { auditLog, type Db } from "@doggodash/db";
import type { AuditEntry as AuditEntryDto } from "@doggodash/shared";
import { desc, lt } from "drizzle-orm";
import type { Secrets } from "../secrets.js";

export interface AuditInput {
  tsMs: number;
  actor: "user" | "system";
  userId: number | null;
  action: string;
  cameraId: string | null;
  /** Serialised to JSON and redacted before it is stored. */
  detail: unknown;
  ip: string | null;
}

export function writeAudit(db: Db, secrets: Secrets, entry: AuditInput): void {
  db.insert(auditLog)
    .values({
      tsMs: entry.tsMs,
      actor: entry.actor,
      userId: entry.userId,
      action: entry.action,
      cameraId: entry.cameraId,
      detail:
        entry.detail === null || entry.detail === undefined
          ? null
          : secrets.redact(JSON.stringify(entry.detail)),
      ip: entry.ip,
    })
    .run();
}

function parseDetail(text: string | null): AuditEntryDto["detail"] {
  if (text === null) return null;
  try {
    return JSON.parse(text) as AuditEntryDto["detail"];
  } catch {
    return text;
  }
}

/** Newest first; `before` is an exclusive id cursor. */
export function listAudit(
  db: Db,
  query: { before?: number | undefined; limit: number },
): AuditEntryDto[] {
  return db
    .select()
    .from(auditLog)
    .where(query.before === undefined ? undefined : lt(auditLog.id, query.before))
    .orderBy(desc(auditLog.id))
    .limit(query.limit)
    .all()
    .map((row) => ({
      id: row.id,
      tsMs: row.tsMs,
      actor: row.actor,
      userId: row.userId,
      action: row.action,
      cameraId: row.cameraId,
      detail: parseDetail(row.detail),
      ip: row.ip,
    }));
}
