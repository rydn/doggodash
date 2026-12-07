// VLM captions (phase 6, docs/phase6-design.md section 4): one caption per dog track or bark
// episode, written by the local VLM. Captions are annotations that can be wrong: they never filter
// or hide a track, a bark or any list item, and stats never read them. Browser safe: zod only.
import { z } from "zod";
import {
  cameraIdSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
} from "./common.js";

export const VLM_SUBJECT_KINDS = ["track", "bark"] as const;
export const VLM_JOB_STATES = ["queued", "running", "done", "failed", "skipped"] as const;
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
  /** The VLM's display name, e.g. "qwen3-vl-2b-instruct-q4_k_m". */
  model: z.string().min(1),
  createdMs: msSchema,
});

export const captionSchema = captionSummarySchema.extend({
  subjectKind: vlmSubjectKindSchema,
  subjectId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  behaviours: captionBehavioursSchema,
  dogsVisible: z.number().int().min(0).max(3),
  modelSha256: sha256,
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

export type VlmSubjectKind = z.infer<typeof vlmSubjectKindSchema>;
export type VlmJobState = z.infer<typeof vlmJobStateSchema>;
export type CaptionBehaviours = z.infer<typeof captionBehavioursSchema>;
export type CaptionSummary = z.infer<typeof captionSummarySchema>;
export type Caption = z.infer<typeof captionSchema>;
export type VlmJob = z.infer<typeof vlmJobSchema>;
export type CaptionResult = z.infer<typeof captionResultSchema>;
export type CaptionRegenerateRequest = z.infer<typeof captionRegenerateRequestSchema>;

export const captionRoutes = defineRoutes({
  get: {
    method: "GET",
    path: "/api/captions",
    query: captionQuerySchema,
    response: captionResultSchema,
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
