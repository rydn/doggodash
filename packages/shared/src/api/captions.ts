// VLM captions (phase 6, docs/phase6-design.md section 4): one caption per dog track or bark
// episode, written by the local VLM or Google Gemini (docs/summaries-design.md section 8). Captions are annotations that can be wrong: they never filter
// or hide a track, a bark or any list item, and stats never read them. Browser safe: zod only.
import { z } from "zod";
import {
  cameraIdSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
} from "./common.js";

export const VLM_SUBJECT_KINDS = ["track", "bark"] as const;
export const VLM_JOB_STATES = ["queued", "running", "done", "failed", "skipped"] as const;
/** Who wrote a caption (or digest prose): the local VLM or Google Gemini. */
export const CAPTION_PROVIDERS = ["local", "gemini"] as const;
/** The behaviours the VLM scores in its JSON answer. */
export const VLM_BEHAVIOURS = [
  "eating",
  "digging",
  "toileting",
  "drinking",
  "playing",
  "sleeping",
] as const;
/** Captions are at most 30 words; the server stores at most this many characters. */
export const CAPTION_MAX_LENGTH = 400;
export const CAPTION_MAX_WORDS = 30;

const unit = z.number().min(0).max(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const vlmSubjectKindSchema = z.enum(VLM_SUBJECT_KINDS);
export const vlmJobStateSchema = z.enum(VLM_JOB_STATES);
export const captionProviderSchema = z.enum(CAPTION_PROVIDERS);

/** The VLM's behaviour scores (0..1 each). */
export const captionBehavioursSchema = z.object({
  eating: unit,
  digging: unit,
  toileting: unit,
  drinking: unit,
  playing: unit,
  sleeping: unit,
});

/** What lists embed (track and bark episode summaries, the home feed). */
export const captionSummarySchema = z.object({
  id: dbIdSchema,
  text: z.string().min(1).max(CAPTION_MAX_LENGTH),
  /** The model's display name, e.g. "qwen3-vl-2b-instruct-q4_k_m" or "gemini-3.5-flash-lite". */
  model: z.string().min(1),
  createdMs: msSchema,
  /** Who wrote it; shown next to every caption. */
  provider: captionProviderSchema,
});

export const captionSchema = captionSummarySchema.extend({
  subjectKind: vlmSubjectKindSchema,
  subjectId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  behaviours: captionBehavioursSchema,
  dogsVisible: z.number().int().min(0).max(3),
  /** The GGUF hash for `local`; null for `gemini`. */
  modelSha256: sha256.nullable(),
  promptVersion: z.number().int().min(1),
  latencyMs: countSchema,
});

export const vlmJobSchema = z.object({
  id: dbIdSchema,
  subjectKind: vlmSubjectKindSchema,
  subjectId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  state: vlmJobStateSchema,
  /** Why it failed or was skipped (fixed text such as backlog, footage_gone, timeout). */
  reason: z.string().nullable(),
  attempts: countSchema,
  enqueuedMs: msSchema,
  startedMs: msSchema.nullable(),
  finishedMs: msSchema.nullable(),
  /** The provider that ran it; null until the job starts. */
  provider: captionProviderSchema.nullable(),
});

const SUBJECT_PATTERN = /^(track|bark):([1-9]\d{0,15})$/;

/** "track:<id>" or "bark:<id>". */
export const captionSubjectSchema = z
  .string()
  .regex(SUBJECT_PATTERN, "must be track:<id> or bark:<id>");

/** The subject a "track:<id>" / "bark:<id>" string names; null when it is not one. */
export function parseCaptionSubject(
  value: string,
): { kind: (typeof VLM_SUBJECT_KINDS)[number]; id: number } | null {
  const m = SUBJECT_PATTERN.exec(value);
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id)) return null;
  return { kind: m[1] as (typeof VLM_SUBJECT_KINDS)[number], id };
}

export function formatCaptionSubject(kind: (typeof VLM_SUBJECT_KINDS)[number], id: number): string {
  return `${kind}:${id}`;
}

export const captionQuerySchema = z.object({ subject: captionSubjectSchema });

/** GET /api/captions: the subject's caption and its job (either may be missing). */
export const captionResultSchema = z.object({
  caption: captionSchema.nullable(),
  job: vlmJobSchema.nullable(),
});

/** Admin: queue the subject again (its caption is replaced when the job is done). */
export const captionRegenerateRequestSchema = z.strictObject({
  subjectKind: vlmSubjectKindSchema,
  subjectId: dbIdSchema,
});

export const captionParamsSchema = z.object({ captionId: fromText(dbIdSchema) });

// ---------------------------------------------------------------------------------------------
// Search (docs/summaries-design.md 2.2): GET /api/captions/search over the captions_fts index.
// Held-out captions never match (the server filters in the same statement). The route works
// whatever the VLM state: turning the VLM off stops new captions, existing ones stay visible.

export const CAPTION_SEARCH_MAX_LIMIT = 100;
export const CAPTION_SEARCH_DEFAULT_LIMIT = 30;
export const CAPTION_SEARCH_MAX_QUERY = 100;
/** At most this many tokens of ?q are used; the rest are ignored. */
export const CAPTION_SEARCH_MAX_TOKENS = 8;
/** A VLM behaviour score at least this high matches ?behaviour. */
export const CAPTION_BEHAVIOUR_MIN_SCORE = 0.5;

/**
 * The search tokens of `q`: NFKC, lower case, runs of letters and digits of 2+ characters,
 * first occurrence only, at most CAPTION_SEARCH_MAX_TOKENS. The server turns each into an FTS5
 * prefix term ("token"*, AND-joined) and the web highlights the same tokens, so quotes,
 * operators and NEAR( in the input are inert. No tokens: no text condition.
 */
export function captionSearchTokens(q: string): string[] {
  const tokens: string[] = [];
  for (const m of q
    .normalize("NFKC")
    .toLowerCase()
    .matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = m[0];
    if (token.length < 2 || tokens.includes(token)) continue;
    tokens.push(token);
    if (tokens.length === CAPTION_SEARCH_MAX_TOKENS) break;
  }
  return tokens;
}

/** Opaque keyset cursor of the search: "<startMs>~<id>" of the last row of a page. */
export const captionCursorSchema = z
  .string()
  .regex(/^\d{1,16}~\d{1,16}$/, "must be a cursor from a previous page");

export function encodeCaptionCursor(row: { startMs: number; id: number }): string {
  return `${row.startMs}~${row.id}`;
}

/** The position a cursor encodes; null when it is not a valid cursor. */
export function decodeCaptionCursor(cursor: string): { startMs: number; id: number } | null {
  if (!captionCursorSchema.safeParse(cursor).success) return null;
  const [startMs, id] = cursor.split("~").map(Number) as [number, number];
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(id) || id < 1) return null;
  return { startMs, id };
}

/**
 * Newest first (startMs, id), keyset paged. from/to select captions whose subject STARTS in
 * [from, to). Unknown query keys are stripped.
 */
export const captionSearchQuerySchema = z
  .object({
    q: z.string().trim().max(CAPTION_SEARCH_MAX_QUERY).optional(),
    cameraId: cameraIdSchema.optional(),
    from: queryMsSchema.optional(),
    to: queryMsSchema.optional(),
    kind: vlmSubjectKindSchema.optional(),
    /** The VLM scored this behaviour at least CAPTION_BEHAVIOUR_MIN_SCORE. */
    behaviour: z.enum(VLM_BEHAVIOURS).optional(),
    cursor: captionCursorSchema.optional(),
    limit: fromText(z.number().int().min(1).max(CAPTION_SEARCH_MAX_LIMIT)).default(
      CAPTION_SEARCH_DEFAULT_LIMIT,
    ),
  })
  .superRefine((q, ctx) => {
    if (q.from !== undefined && q.to !== undefined && q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    }
  });

/** A caption with its subject: search results and the notable captions of summaries. */
export const captionHitSchema = captionSummarySchema.extend({
  subjectKind: vlmSubjectKindSchema,
  subjectId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  promptVersion: z.number().int().min(1),
  /** The behaviour the VLM scored highest, when that score is at least 0.5. */
  topBehaviour: z.enum(VLM_BEHAVIOURS).nullable(),
});

export const captionSearchSchema = z.object({
  items: z.array(captionHitSchema),
  /** Pass as ?cursor for the next (older) page; null on the last page. */
  nextCursor: captionCursorSchema.nullable(),
});

export type VlmSubjectKind = z.infer<typeof vlmSubjectKindSchema>;
export type VlmJobState = z.infer<typeof vlmJobStateSchema>;
export type CaptionProvider = z.infer<typeof captionProviderSchema>;
export type CaptionBehaviours = z.infer<typeof captionBehavioursSchema>;
export type CaptionSummary = z.infer<typeof captionSummarySchema>;
export type Caption = z.infer<typeof captionSchema>;
export type VlmJob = z.infer<typeof vlmJobSchema>;
export type CaptionResult = z.infer<typeof captionResultSchema>;
export type CaptionRegenerateRequest = z.infer<typeof captionRegenerateRequestSchema>;
export type VlmBehaviour = (typeof VLM_BEHAVIOURS)[number];
export type CaptionSearchQuery = z.infer<typeof captionSearchQuerySchema>;
export type CaptionHit = z.infer<typeof captionHitSchema>;
export type CaptionSearch = z.infer<typeof captionSearchSchema>;

export const captionRoutes = defineRoutes({
  get: {
    method: "GET",
    path: "/api/captions",
    query: captionQuerySchema,
    response: captionResultSchema,
  },
  /** Full-text and filter search, newest first; held-out captions never match. */
  search: {
    method: "GET",
    path: "/api/captions/search",
    query: captionSearchQuerySchema,
    response: captionSearchSchema,
  },
  /** Admin only; 202 with the queued job. */
  regenerate: {
    method: "POST",
    path: "/api/captions/regenerate",
    body: captionRegenerateRequestSchema,
    response: vlmJobSchema,
    status: 202,
  },
  /** Admin only. */
  delete: {
    method: "DELETE",
    path: "/api/captions/:captionId",
    params: captionParamsSchema,
    status: 204,
  },
});
