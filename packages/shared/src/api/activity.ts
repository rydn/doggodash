// Activity (phase 4): what each dog did, derived by the server from ended dog-group tracks:
// activity segments (stationary / walking / running with posture), zone visits with transitions,
// and playing interactions between two tracks. Browser safe: zod only.
import { z } from "zod";
import {
  cameraIdSchema,
  cameraParamsSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
} from "./common.js";
import { postureSchema } from "./identity.js";
import { TIMELINE_MAX_SPAN_MS } from "./recordings.js";

export const ACTIVITY_STATES = ["stationary", "walking", "running"] as const;
export const INTERACTION_KINDS = ["playing"] as const;

/** The list routes cover at most a week. */
export const ACTIVITY_MAX_SPAN_MS = 7 * 24 * 3_600_000;
/** The timeline lanes cover the same span as the timeline they sit under. */
export const ACTIVITY_LANES_MAX_SPAN_MS = TIMELINE_MAX_SPAN_MS;

export const activityStateSchema = z.enum(ACTIVITY_STATES);
export const interactionKindSchema = z.enum(INTERACTION_KINDS);

const unit = z.number().min(0).max(1);
/** Body lengths per second. */
const speed = z.number().min(0);

function range(maxSpanMs: number) {
  return (q: { from: number; to: number }, ctx: z.RefinementCtx) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > maxSpanMs) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `range must be at most ${maxSpanMs / 3_600_000} hours`,
      });
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Segments

export const activitySegmentSchema = z.object({
  id: dbIdSchema,
  trackId: dbIdSchema,
  cameraId: cameraIdSchema,
  /** The track's effective identity (null unless it is one of the user's dogs). */
  dogId: dbIdSchema.nullable(),
  startMs: msSchema,
  endMs: msSchema,
  state: activityStateSchema,
  /** Stationary segments only, from the posture head; null without one. */
  posture: postureSchema.nullable(),
  meanSpeed: speed,
  /** Phase 6: share of posed samples with the nose below the withers; null without poses. */
  headDownRatio: z.number().min(0).max(1).nullish(),
  /** Phase 6: share of the segment's samples with a usable pose; null before phase 6. */
  poseCoverage: z.number().min(0).max(1).nullish(),
});

/** Segments overlapping [from, to) of a dog or a camera (one of them), oldest first. */
export const activitySegmentsQuerySchema = z
  .object({
    dogId: fromText(dbIdSchema).optional(),
    cameraId: cameraIdSchema.optional(),
    from: queryMsSchema,
    to: queryMsSchema,
  })
  .superRefine((q, ctx) => {
    if (q.dogId === undefined && q.cameraId === undefined) {
      ctx.addIssue({ code: "custom", path: ["dogId"], message: "give dogId or cameraId" });
    }
    range(ACTIVITY_MAX_SPAN_MS)(q, ctx);
  });

export const activitySegmentListSchema = z.array(activitySegmentSchema);

// ---------------------------------------------------------------------------------------------
// Zone visits

export const zoneVisitSchema = z.object({
  id: dbIdSchema,
  zoneId: dbIdSchema,
  zoneName: z.string(),
  cameraId: cameraIdSchema,
  /** null for unknown / not-ours tracks (one visit per track, no transitions). */
  dogId: dbIdSchema.nullable(),
  /** null once that track was pruned. */
  firstTrackId: dbIdSchema.nullable(),
  enterMs: msSchema,
  /** null while the visit is open. */
  exitMs: msSchema.nullable(),
  /** Time actually inside (gaps between merged tracks excluded). */
  dwellMs: countSchema,
  /** The zone this dog came from (a transition), if any. */
  fromZoneId: dbIdSchema.nullable(),
  /** Tracks merged into the visit. */
  tracks: countSchema,
});

/** Visits overlapping [from, to) of a dog or a zone (one of them), oldest first. */
export const zoneVisitsQuerySchema = z
  .object({
    dogId: fromText(dbIdSchema).optional(),
    zoneId: fromText(dbIdSchema).optional(),
    from: queryMsSchema,
    to: queryMsSchema,
  })
  .superRefine((q, ctx) => {
    if (q.dogId === undefined && q.zoneId === undefined) {
      ctx.addIssue({ code: "custom", path: ["dogId"], message: "give dogId or zoneId" });
    }
    range(ACTIVITY_MAX_SPAN_MS)(q, ctx);
  });

export const zoneVisitListSchema = z.array(zoneVisitSchema);

// ---------------------------------------------------------------------------------------------
// Interactions

export const interactionSchema = z.object({
  id: dbIdSchema,
  kind: interactionKindSchema,
  cameraId: cameraIdSchema,
  /** trackA < trackB. */
  trackA: dbIdSchema,
  trackB: dbIdSchema,
  /** Effective identities (null unless one of the user's dogs). */
  dogA: dbIdSchema.nullable(),
  dogB: dbIdSchema.nullable(),
  startMs: msSchema,
  endMs: msSchema,
  /** Share of positive instants inside the interval. */
  score: unit,
});

export const interactionsQuerySchema = z
  .object({ cameraId: cameraIdSchema.optional(), from: queryMsSchema, to: queryMsSchema })
  .superRefine(range(ACTIVITY_MAX_SPAN_MS));

export const interactionListSchema = z.array(interactionSchema);

// ---------------------------------------------------------------------------------------------
// Timeline lanes (compact)

export const activityLanesQuerySchema = z
  .object({ from: queryMsSchema, to: queryMsSchema })
  .superRefine(range(ACTIVITY_LANES_MAX_SPAN_MS));

/** Segments and interactions of one camera overlapping [from, to), oldest first. */
export const activityLanesSchema = z.object({
  segments: z.array(
    z.object({
      trackId: dbIdSchema,
      dogId: dbIdSchema.nullable(),
      startMs: msSchema,
      endMs: msSchema,
      state: activityStateSchema,
      posture: postureSchema.nullable(),
    }),
  ),
  interactions: z.array(
    z.object({
      id: dbIdSchema,
      trackA: dbIdSchema,
      trackB: dbIdSchema,
      dogA: dbIdSchema.nullable(),
      dogB: dbIdSchema.nullable(),
      startMs: msSchema,
      endMs: msSchema,
    }),
  ),
});

export type ActivityState = z.infer<typeof activityStateSchema>;
export type InteractionKind = z.infer<typeof interactionKindSchema>;
export type ActivitySegment = z.infer<typeof activitySegmentSchema>;
export type ActivitySegmentsQuery = z.infer<typeof activitySegmentsQuerySchema>;
export type ZoneVisit = z.infer<typeof zoneVisitSchema>;
export type ZoneVisitsQuery = z.infer<typeof zoneVisitsQuerySchema>;
export type Interaction = z.infer<typeof interactionSchema>;
export type InteractionsQuery = z.infer<typeof interactionsQuerySchema>;
export type ActivityLanes = z.infer<typeof activityLanesSchema>;

export const activityRoutes = defineRoutes({
  segments: {
    method: "GET",
    path: "/api/activity/segments",
    query: activitySegmentsQuerySchema,
    response: activitySegmentListSchema,
  },
  zoneVisits: {
    method: "GET",
    path: "/api/activity/zone-visits",
    query: zoneVisitsQuerySchema,
    response: zoneVisitListSchema,
  },
  interactions: {
    method: "GET",
    path: "/api/activity/interactions",
    query: interactionsQuerySchema,
    response: interactionListSchema,
  },
  // Under /cameras/ like the analytics markers.
  lanes: {
    method: "GET",
    path: "/api/activity/cameras/:cameraId/lanes",
    params: cameraParamsSchema,
    query: activityLanesQuerySchema,
    response: activityLanesSchema,
  },
});
