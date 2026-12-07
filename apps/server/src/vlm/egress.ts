// Cloud egress records (docs/summaries-design.md 8.4): one audit row (actor system) per Gemini
// call with ids, counts, bytes and tokens only, never caption text, frames, prompts or the key.
// The 24 h call and token counts (status, the daily cap) are summed from these rows.
import { auditLog, type Db } from "@doggodash/db";
import type { VlmSubjectKind } from "@doggodash/shared";
import { and, gte, inArray, sql } from "drizzle-orm";

export const EGRESS_ACTIONS = {
  caption: "vlm.cloud_call",
  prose: "vlm.cloud_prose",
} as const;

/** Rows that count against gemini.maxCallsPerDay (each by its HTTP attempts). */
const COUNTED_ACTIONS = [EGRESS_ACTIONS.caption, EGRESS_ACTIONS.prose];

/** How a call ended (fixed values). */
export type EgressOutcome =
  | "ok"
  | "blocked"
  | "bad_answer"
  | "rejected"
  | "auth_failed"
  | "transient"
  | "timeout"
  | "aborted";

/** Every field an egress audit row may carry. Nothing else is ever written. */
export interface EgressDetail {
  provider: "gemini";
  model: string;
  /** The response's modelVersion (validated shape) or null. */
  modelVersion: string | null;
  jobId: number | null;
  subjectKind: VlmSubjectKind | null;
  subjectId: number | null;
  frames: number;
  /** HTTP attempts made (retries included). */
  attempts: number;
  bytesSent: number;
  httpStatus: number | null;
  outcome: EgressOutcome;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

const FIELDS: readonly (keyof EgressDetail)[] = [
  "provider",
  "model",
  "modelVersion",
  "jobId",
  "subjectKind",
  "subjectId",
  "frames",
  "attempts",
  "bytesSent",
  "httpStatus",
  "outcome",
  "inputTokens",
  "outputTokens",
  "latencyMs",
];

/** Only the listed fields, in a fixed order (a caller cannot slip in more). */
export function egressDetail(detail: EgressDetail): EgressDetail {
  return Object.fromEntries(FIELDS.map((k) => [k, detail[k]])) as unknown as EgressDetail;
}

export function writeEgressAudit(
  db: Db,
  tsMs: number,
  action: (typeof EGRESS_ACTIONS)[keyof typeof EGRESS_ACTIONS],
  detail: EgressDetail,
): void {
  db.insert(auditLog)
    .values({
      tsMs,
      actor: "system",
      userId: null,
      action,
      cameraId: null,
      detail: JSON.stringify(egressDetail(detail)),
      ip: null,
    })
    .run();
}

export interface EgressUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Gemini requests (captions and prose, every HTTP attempt: a call retried twice counts 3) and
 * their tokens since `sinceMs`.
 */
export function egressUsageSince(db: Db, sinceMs: number): EgressUsage {
  const row = db
    .select({
      calls: sql<number>`coalesce(sum(max(1, coalesce(json_extract(${auditLog.detail}, '$.attempts'), 1))), 0)`,
      input: sql<number | null>`sum(json_extract(${auditLog.detail}, '$.inputTokens'))`,
      output: sql<number | null>`sum(json_extract(${auditLog.detail}, '$.outputTokens'))`,
    })
    .from(auditLog)
    .where(and(inArray(auditLog.action, COUNTED_ACTIONS), gte(auditLog.tsMs, sinceMs)))
    .get();
  return {
    calls: row?.calls ?? 0,
    inputTokens: Math.max(0, Math.round(row?.input ?? 0)),
    outputTokens: Math.max(0, Math.round(row?.output ?? 0)),
  };
}
