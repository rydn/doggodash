// Caption search (docs/summaries-design.md 2.2): GET /api/captions/search. The text condition is
// an FTS5 MATCH built only from captionSearchTokens() (letters and digits), each quoted as a
// prefix term and AND-joined, and bound as a parameter: quotes, operators and NEAR( in ?q are
// inert. Held-out captions are excluded in the same statement (captionHeldOutSql), so no text,
// count or position leaks. Existing captions are searchable whatever the VLM state (coordinator
// decision: VLM off only stops generating).
import { captions, type Db } from "@doggodash/db";
import {
  CAPTION_BEHAVIOUR_MIN_SCORE,
  type CaptionSearch,
  type CaptionSearchQuery,
  captionSearchTokens,
  decodeCaptionCursor,
  encodeCaptionCursor,
  VLM_BEHAVIOURS,
  type VlmBehaviour,
} from "@doggodash/shared";
import { and, desc, eq, gte, lt, type SQL, sql } from "drizzle-orm";
import { HttpError } from "../http/errors.js";
import { topBehaviourOf } from "../summaries/window.js";
import { captionHeldOutSql } from "./queries.js";

/** The FTS5 MATCH expression for `q`, or null when it has no tokens (no text condition). */
export function captionMatchExpression(q: string | undefined): string | null {
  const tokens = captionSearchTokens(q ?? "");
  if (tokens.length === 0) return null;
  // Tokens are [\p{L}\p{N}]+ only; doubling quotes keeps the expression safe regardless.
  return tokens.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" AND ");
}

function scoresOf(json: string): Partial<Record<VlmBehaviour, number>> {
  try {
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== "object") return {};
    const out: Partial<Record<VlmBehaviour, number>> = {};
    for (const b of VLM_BEHAVIOURS) {
      const v = (value as Record<string, unknown>)[b];
      if (typeof v === "number" && Number.isFinite(v)) out[b] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Newest first by (startMs, id), keyset paged; 400 on a cursor that does not decode. */
export function searchCaptions(db: Db, query: CaptionSearchQuery): CaptionSearch {
  const c = captions;
  const cursor = query.cursor === undefined ? null : decodeCaptionCursor(query.cursor);
  if (query.cursor !== undefined && cursor === null) {
    throw new HttpError(400, "bad_request", "cursor must come from a previous page");
  }
  const match = captionMatchExpression(query.q);
  const heldOut = (kind: "track" | "bark") =>
    captionHeldOutSql(kind, c.cameraId, c.startMs, c.endMs, c.subjectId);
  const where: (SQL | undefined)[] = [
    // The text term first, and not index-driving (unary +): SQLite builds the FTS hit set once and
    // walks captions_start newest first, so the held-out check below runs only on hits until the
    // page is full. Driving from the FTS list instead checked every hit (50 000 for "do") and
    // then sorted: 1.8 s on the event loop (test/vlm/search-perf.test.ts).
    match === null
      ? undefined
      : sql`+${c.id} IN (SELECT rowid FROM captions_fts WHERE captions_fts MATCH ${match})`,
    // One statement for both kinds: each row is checked against its own kind's held-out rule.
    sql`NOT (CASE WHEN ${c.subjectKind} = 'track' THEN ${heldOut("track")} ELSE ${heldOut("bark")} END)`,
    // Not index-driving either (unary +): as a plain equality SQLite drove from captions_subject,
    // checked every caption of that kind and then sorted (about 100 ms here, 255 ms on CI).
    query.kind === undefined ? undefined : sql`+${c.subjectKind} = ${query.kind}`,
    query.cameraId === undefined ? undefined : eq(c.cameraId, query.cameraId),
    query.from === undefined ? undefined : gte(c.startMs, query.from),
    query.to === undefined ? undefined : lt(c.startMs, query.to),
    query.behaviour === undefined
      ? undefined
      : sql`json_extract(${c.behaviours}, ${`$.${query.behaviour}`}) >= ${CAPTION_BEHAVIOUR_MIN_SCORE}`,
    cursor === null ? undefined : sql`(${c.startMs}, ${c.id}) < (${cursor.startMs}, ${cursor.id})`,
  ];
  const rows = db
    .select({
      id: c.id,
      text: c.text,
      model: c.model,
      createdMs: c.createdMs,
      provider: c.provider,
      subjectKind: c.subjectKind,
      subjectId: c.subjectId,
      cameraId: c.cameraId,
      startMs: c.startMs,
      endMs: c.endMs,
      promptVersion: c.promptVersion,
      behaviours: c.behaviours,
    })
    .from(c)
    .where(and(...where))
    .orderBy(desc(c.startMs), desc(c.id))
    .limit(query.limit + 1)
    .all();
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(({ behaviours, ...row }) => ({
      ...row,
      topBehaviour: topBehaviourOf(scoresOf(behaviours)).top,
    })),
    nextCursor: rows.length > query.limit && last ? encodeCaptionCursor(last) : null,
  };
}
