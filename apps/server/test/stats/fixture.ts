// Shared synthetic seeding for the statistics tests (design-9): N local days on two cameras with
// dog tracks and their activity segments, identities (a correction, a held-out span, not_ours, a
// cat, a pending track), persons, a bird, bark episodes (a duplicate, a continuation chain, a
// rejected one, a not_dog label), zone visits, coverage and stream_health with an outage.
// Synthetic only: dogs "Dog A" and "Dog B", cameras fake-1 / fake-2 of the test config.
//
// Every day follows DAY_PLAN (local wall times); special days change it (see SeedOptions). The
// manifest returned by seedStatsFixture lists every row with the dog_key the blind rule must give
// it, so tests compare rollups with hand-computed truth (NORMAL_DAY_TRUTH) or with the manifest.
import { randomUUID } from "node:crypto";
import {
  activitySegments,
  analyticsCoverage,
  audioCoverage,
  audioLabels,
  barkEpisodes,
  cameraPresets,
  type Db,
  type DbHandle,
  DOG_KEY_HIDDEN,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_UNKNOWN,
  dogs,
  identitySpans,
  rollupDay,
  rollupMinute,
  trackIdentities,
  trackSamples,
  zones,
  zoneVisits,
} from "@doggodash/db";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { OPEN_HORIZONS } from "../../src/stats/sources.js";
import {
  addDays,
  type DayKey,
  DEFAULT_NIGHT,
  dayBounds,
  daysBetween,
  MINUTE_MS,
  wallHourStartMs,
} from "../../src/stats/time.js";
import type { Horizons, StatsContext } from "../../src/stats/types.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { memoryDb, testConfigs } from "../helpers.js";

export const TZ = "Europe/London";
export const CAM1 = "fake-1";
export const CAM2 = "fake-2";
export const CAMERAS = [CAM1, CAM2] as const;
/** Default first day: four days whose last one (2026-03-29) is the London spring-forward day (23 h). */
export const FIRST_DAY = "2026-03-26";

// ---------------------------------------------------------------------------------------------
// Database and low-level builders

/** In-memory database with the two test cameras. */
export function statsDb(): DbHandle {
  const handle = memoryDb();
  reconcileCameras(handle.db, testConfigs("/tmp/unused").cameras, 0);
  return handle;
}

export function insertDogs(db: Db): { dogA: number; dogB: number } {
  const add = (name: string, color: string) =>
    db
      .insert(dogs)
      .values({ name, color, createdMs: 0, updatedMs: 0 })
      .returning({ id: dogs.id })
      .get().id;
  return { dogA: add("Dog A", "#336699"), dogB: add("Dog B", "#993366") };
}

/** Instant of local wall time "HH:MM" or "HH:MM:SS" on day (DST aware). */
export function at(day: DayKey, time: string, tz = TZ): number {
  const [h = 0, m = 0, s = 0] = time.split(":").map(Number);
  return wallHourStartMs(day, h, tz) + m * MINUTE_MS + s * 1000;
}

export type SegState = "stationary" | "walking" | "running";

export interface SegSpec {
  state: SegState;
  startMs: number;
  endMs: number;
  /** Body lengths per second (default 0 for stationary, 1 otherwise). */
  meanSpeed?: number;
}

export type AutoIdentity =
  | { status: "dog"; dogId: number }
  | { status: "unknown" | "not_ours" | "pending" };

export type Correction =
  | { kind: "dog"; dogId: number }
  | { kind: "not_ours" | "mixed" | "not_a_dog" };

export interface DogTrackSpec {
  cameraId: string;
  class?: "dog" | "cat";
  startMs: number;
  endMs: number;
  presetId?: number | null;
  /** null: no track_identities row (pending). Default: pending row. */
  auto?: AutoIdentity | null;
  correction?: Correction | null;
  embeddings?: number;
  /** Default: one walking segment over the whole track. */
  segments?: SegSpec[];
  /** Sample every this many ms (0: none). Samples carry `box`. */
  sampleStepMs?: number;
  box?: Box;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const DEFAULT_BOX: Box = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };

function effectiveOf(
  auto: AutoIdentity | null,
  correction: Correction | null,
): { status: string; dogId: number | null } {
  if (correction) {
    return correction.kind === "dog"
      ? { status: "dog", dogId: correction.dogId }
      : { status: correction.kind, dogId: null };
  }
  if (auto === null) return { status: "pending", dogId: null };
  return auto.status === "dog"
    ? { status: "dog", dogId: auto.dogId }
    : { status: auto.status, dogId: null };
}

function insertSamples(
  db: Db,
  trackId: number,
  startMs: number,
  endMs: number,
  step: number,
  box: Box,
  stationary: boolean,
): void {
  if (step <= 0) return;
  const rows = [];
  for (let t = startMs; t < endMs; t += step) {
    rows.push({ trackId, tsMs: t, ...box, score: 0.8, stationary, speed: stationary ? 0 : 1 });
  }
  for (let i = 0; i < rows.length; i += 500)
    db.insert(trackSamples)
      .values(rows.slice(i, i + 500))
      .run();
}

/** A dog-group track with its identity row and activity segments, inserted the way ingest stores them. */
export function addDogTrack(db: Db, spec: DogTrackSpec): number {
  const { id } = insertTrack(db, {
    cameraId: spec.cameraId,
    class: spec.class ?? "dog",
    startMs: spec.startMs,
    endMs: spec.endMs,
    presetId: spec.presetId ?? null,
    best: spec.box ?? DEFAULT_BOX,
  });
  const auto = spec.auto === undefined ? { status: "pending" as const } : spec.auto;
  const correction = spec.correction ?? null;
  const eff = effectiveOf(auto, correction);
  if (auto !== null) {
    db.insert(trackIdentities)
      .values({
        trackId: id,
        autoStatus: auto.status,
        autoDogId: auto.status === "dog" ? auto.dogId : null,
        autoConfidence: auto.status === "pending" ? null : 0.9,
        embeddings: spec.embeddings ?? (auto.status === "pending" ? 0 : 3),
        computedMs: auto.status === "pending" ? null : spec.endMs,
        correction: correction?.kind ?? null,
        correctionDogId: correction?.kind === "dog" ? correction.dogId : null,
        correctedMs: correction ? spec.endMs : null,
        effectiveStatus: eff.status as "pending",
        effectiveDogId: eff.dogId,
      })
      .run();
  }
  const segments = spec.segments ?? [
    { state: "walking", startMs: spec.startMs, endMs: spec.endMs },
  ];
  for (const s of segments) {
    db.insert(activitySegments)
      .values({
        trackId: id,
        cameraId: spec.cameraId,
        presetId: spec.presetId ?? null,
        dogId: eff.dogId,
        startMs: s.startMs,
        endMs: s.endMs,
        state: s.state,
        meanSpeed: s.meanSpeed ?? (s.state === "stationary" ? 0 : 1),
        samples: Math.max(1, Math.round((s.endMs - s.startMs) / 1000)),
      })
      .run();
    insertSamples(
      db,
      id,
      s.startMs,
      s.endMs,
      spec.sampleStepMs ?? 0,
      spec.box ?? DEFAULT_BOX,
      s.state === "stationary",
    );
  }
  return id;
}

/** A person or bird track (no identity, no segments). */
export function addOtherTrack(
  db: Db,
  spec: {
    cameraId: string;
    class: "person" | "bird";
    startMs: number;
    endMs: number | null;
    lastSeenMs?: number;
    presetId?: number | null;
    sampleStepMs?: number;
    box?: Box;
  },
): number {
  const { id } = insertTrack(db, {
    cameraId: spec.cameraId,
    class: spec.class,
    startMs: spec.startMs,
    endMs: spec.endMs,
    ...(spec.lastSeenMs === undefined ? {} : { lastSeenMs: spec.lastSeenMs }),
    presetId: spec.presetId ?? null,
    best: spec.box ?? DEFAULT_BOX,
  });
  const end = spec.endMs ?? spec.lastSeenMs ?? spec.startMs;
  insertSamples(db, id, spec.startMs, end, spec.sampleStepMs ?? 0, spec.box ?? DEFAULT_BOX, false);
  return id;
}

export interface EpisodeSpec {
  cameraId: string;
  startMs: number;
  /** null: still open. */
  endMs: number | null;
  kind?: "bark" | "howl" | "whine" | "growl";
  barkCount?: number | null;
  attribution?: "pending" | "visible" | "other_camera" | "unattributed";
  trackId?: number | null;
  review?: "unreviewed" | "confirmed" | "corrected" | "rejected";
  continuationOfId?: number | null;
  duplicateOfId?: number | null;
  endReason?: "quiet" | "max_duration";
}

export function addEpisode(db: Db, spec: EpisodeSpec): number {
  return db
    .insert(barkEpisodes)
    .values({
      uuid: randomUUID(),
      cameraId: spec.cameraId,
      bootId: "boot-1",
      startMs: spec.startMs,
      endMs: spec.endMs,
      kind: spec.kind ?? "bark",
      endReason: spec.endMs === null ? null : (spec.endReason ?? "quiet"),
      barkCount: spec.endMs === null ? null : spec.barkCount === undefined ? 1 : spec.barkCount,
      tagger: "tone",
      continuationOfId: spec.continuationOfId ?? null,
      duplicateOfId: spec.duplicateOfId ?? null,
      attribution: spec.attribution ?? "unattributed",
      trackId: spec.trackId ?? null,
      review: spec.review ?? "unreviewed",
      createdMs: spec.startMs,
    })
    .returning({ id: barkEpisodes.id })
    .get().id;
}

export function addAudioLabel(
  db: Db,
  episodeId: number,
  spec: {
    cameraId: string;
    startMs: number;
    endMs: number;
    label: "bark" | "howl" | "whine" | "growl" | "not_dog" | "other_dog" | "unsure";
    barkCount?: number | null;
  },
): void {
  db.insert(audioLabels)
    .values({
      cameraId: spec.cameraId,
      episodeId,
      startMs: spec.startMs,
      endMs: spec.endMs,
      label: spec.label,
      barkCount: spec.barkCount ?? null,
      source: "episode",
      createdMs: spec.endMs,
      updatedMs: spec.endMs,
    })
    .run();
}

export function addHeldOutSpan(
  db: Db,
  spec: { cameraId: string | null; startMs: number; endMs: number },
): number {
  return db
    .insert(identitySpans)
    .values({ ...spec, complete: true, heldOut: true, createdMs: 0, updatedMs: 0 })
    .returning({ id: identitySpans.id })
    .get().id;
}

export function addCoverage(
  db: Db,
  kind: "analytics" | "audio",
  spec: { cameraId: string; startMs: number; endMs: number; state: string },
): void {
  if (kind === "analytics") {
    db.insert(analyticsCoverage)
      .values({ ...spec, state: spec.state as "analysing" })
      .run();
  } else {
    db.insert(audioCoverage)
      .values({ ...spec, state: spec.state as "listening" })
      .run();
  }
}

/** One stream_health row per minute of [fromMs, toMs) for each stream in `streams`. */
export function addHealth(
  handle: DbHandle,
  cameraId: string,
  fromMs: number,
  toMs: number,
  state: "online" | "offline" | "idle" | "degraded",
  streams: ReadonlyArray<"main" | "sub"> = ["main"],
): void {
  const insert = handle.sqlite.prepare(
    `INSERT INTO stream_health (camera_id, stream_kind, minute_ms, state, recorder_restarts)
     VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (camera_id, stream_kind, minute_ms) DO UPDATE SET state = excluded.state`,
  );
  for (const kind of streams) {
    for (let m = fromMs; m < toMs; m += MINUTE_MS) insert.run(cameraId, kind, m, state);
  }
}

export function addPreset(db: Db, cameraId: string, name: string): number {
  return db
    .insert(cameraPresets)
    .values({ cameraId, onvifToken: `tok-${name}`, name, createdMs: 0, updatedMs: 0 })
    .returning({ id: cameraPresets.id })
    .get().id;
}

export function addZone(db: Db, cameraId: string, name: string, presetId: number | null): number {
  return db
    .insert(zones)
    .values({
      cameraId,
      presetId,
      name,
      kind: "include",
      polygon: "[[0,0],[1,0],[1,1]]",
      createdMs: 0,
      updatedMs: 0,
    })
    .returning({ id: zones.id })
    .get().id;
}

export function addZoneVisit(
  db: Db,
  spec: {
    zoneId: number;
    cameraId: string;
    dogId: number | null;
    firstTrackId: number | null;
    enterMs: number;
    exitMs: number;
    fromZoneId?: number | null;
  },
): void {
  db.insert(zoneVisits)
    .values({
      ...spec,
      fromZoneId: spec.fromZoneId ?? null,
      dwellMs: spec.exitMs - spec.enterMs,
      tracks: 1,
    })
    .run();
}

// ---------------------------------------------------------------------------------------------
// The day plan

/*
 * Every day, local wall times (dog_key on a normal day):
 * fake-1  T1 Dog A 08:00-08:30: walking 08:00-08:10 (0.5 bl/s), stationary 08:10-08:25,
 *            running 08:25-08:30 (2 bl/s); preset "door"; samples box (0.1, 0.5, 0.1, 0.2)
 *         T2 Dog B 08:05-08:20 stationary; preset "door"
 *         T4 Dog A 12:10-12:15 walking (1 bl/s)                (overlaps T3 on fake-2)
 *         T7 cat (no identity row) 17:00-17:02 stationary      (-3)
 *         P1 person 08:15-08:40; preset "door"
 *         E1 bark 08:02:00-08:02:30, 5 barks, visible -> T1
 *         E3 bark 21:00:00-21:05:00, 40 barks, max_duration, unattributed (chain root)
 *         E4 bark 21:05:00-21:07:00, 10 barks, continuation of E3
 *         E5 bark 22:00:00-22:00:10, rejected in review (never counted)
 *         stream_health: main online all day, except 03:00-03:10 main offline + sub online
 *         zones: Dog A "door" 08:00-08:10, then "bed" 08:10-08:25 (from "door")
 * fake-2  T3 Dog A 12:00-12:20 walking (1 bl/s)
 *         T5 auto unknown 15:00-15:05 walking                  (-1)
 *         T6 auto not_ours 16:00-16:04 walking                 (-3)
 *         T8 dog, no identity row (pending) 18:00-18:01 walking (-1)
 *         B1 bird 16:02-16:03
 *         E2 bark 08:02:05-08:02:25, 4 barks, duplicate of E1, other_camera -> T1 (never counted)
 *         E6 bark 22:30:00-22:30:20, 3 barks, labelled not_dog (never counted)
 *         E7 howl 12:05:00-12:05:40, bark_count NULL, visible -> T3
 *         stream_health: main online all day; zone "yard": T5 15:00-15:05 (dog_id NULL)
 * Both cameras: analytics 'analysing' and audio 'listening' all day.
 */

/**
 * Hand-computed rollup_minute sums of one NORMAL day (no special day), per camera and dog_key.
 * ms unless named otherwise; distance in body lengths.
 */
export const NORMAL_DAY_TRUTH = {
  [CAM1]: {
    dogA: {
      visibleMs: 35 * 60_000,
      activeMs: 20 * 60_000,
      runningMs: 5 * 60_000,
      restingMs: 15 * 60_000,
      distanceBl: 1200,
      barkMs: 30_000,
      barkEpisodes: 1,
      barkCount: 5,
    },
    dogB: {
      visibleMs: 15 * 60_000,
      activeMs: 0,
      runningMs: 0,
      restingMs: 15 * 60_000,
      distanceBl: 0,
      barkMs: 0,
      barkEpisodes: 0,
      barkCount: 0,
    },
    other: {
      visibleMs: 2 * 60_000,
      activeMs: 0,
      runningMs: 0,
      restingMs: 2 * 60_000,
      distanceBl: 0,
    },
    camera: {
      personMs: 25 * 60_000,
      otherAnimalMs: 2 * 60_000,
      dogPersonMs: 15 * 60_000,
      togetherMs: 15 * 60_000,
      barkMs: 450_000,
      barkEpisodes: 3,
      barkCount: 55,
    },
  },
  [CAM2]: {
    dogA: {
      visibleMs: 20 * 60_000,
      activeMs: 20 * 60_000,
      runningMs: 0,
      restingMs: 0,
      distanceBl: 1200,
      barkMs: 40_000,
      barkEpisodes: 1,
      barkCount: 0,
    },
    unknown: { visibleMs: 6 * 60_000, activeMs: 6 * 60_000, distanceBl: 360 },
    other: { visibleMs: 4 * 60_000, activeMs: 4 * 60_000, distanceBl: 240 },
    camera: {
      personMs: 0,
      otherAnimalMs: 4 * 60_000,
      dogPersonMs: 0,
      togetherMs: 0,
      barkMs: 40_000,
      barkEpisodes: 1,
      barkCount: 0,
    },
  },
} as const;

export interface SeedOptions {
  firstDay?: DayKey;
  days?: number;
  tz?: string;
  /** Day index whose T5 is corrected to Dog B (default 1; -1: none). */
  correctionDay?: number;
  /**
   * Day index with a held-out span (every camera) 07:30-09:00 (default 2; -1: none): T1 stays
   * auto Dog A uncorrected (-> hidden, and so does E1), T2 is auto Dog A corrected to Dog B
   * (-> Dog B). Together on fake-1 is then 0 (only one known dog).
   */
  heldOutDay?: number;
  /**
   * Day index with a fake-2 outage 11:00-13:00 (default 3; -1: none): stream_health offline,
   * coverage 'stream_error' (analytics and audio), and no T3 / E7 that day.
   */
  outageDay?: number;
  /** Sample step of every track in ms (0: no track_samples; default 0). */
  sampleStepMs?: number;
  /** Write stream_health rows (default true). */
  health?: boolean;
}

export interface SeededTrack {
  id: number;
  label: string;
  day: DayKey;
  cameraId: string;
  class: "dog" | "cat" | "person" | "bird";
  startMs: number;
  endMs: number;
  /** The dog_key the blind rule must give it (null: not a dog-group track). */
  dogKey: number | null;
  presetId: number | null;
  segments: SegSpec[];
  box: Box;
}

export interface SeededEpisode {
  id: number;
  label: string;
  day: DayKey;
  cameraId: string;
  startMs: number;
  endMs: number;
  kind: "bark" | "howl" | "whine" | "growl";
  barkCount: number;
  /** Counted at all (not rejected, not labelled not_dog). */
  counted: boolean;
  duplicate: boolean;
  /** Root of its continuation chain (itself for a root). */
  chainRootId: number;
  /** dog_key of the attributed track, null when unattributed. */
  dogKey: number | null;
}

export interface StatsFixture {
  handle: DbHandle;
  db: Db;
  tz: string;
  days: DayKey[];
  dogA: number;
  dogB: number;
  presets: { door: number };
  zones: { door: number; bed: number; yard: number };
  tracks: SeededTrack[];
  episodes: SeededEpisode[];
  heldOut: { day: DayKey; startMs: number; endMs: number } | null;
  outage: { day: DayKey; cameraId: string; startMs: number; endMs: number } | null;
  /** [start of the first day, end of the last day). */
  range: { startMs: number; endMs: number };
  /** A context that rebuilds everything (open horizons) at `nowMs` (default: range end + 1 h). */
  ctx(nowMs?: number, horizons?: Horizons): StatsContext;
  track(label: string, day: DayKey): SeededTrack;
  episode(label: string, day: DayKey): SeededEpisode;
}

/** Seeds the plan over `days` local days; everything in one transaction. */
export function seedStatsFixture(options: SeedOptions = {}): StatsFixture {
  const tz = options.tz ?? TZ;
  const firstDay = options.firstDay ?? FIRST_DAY;
  const n = options.days ?? 4;
  const correctionDay = options.correctionDay ?? 1;
  const heldOutDay = options.heldOutDay ?? 2;
  const outageDay = options.outageDay ?? 3;
  const step = options.sampleStepMs ?? 0;
  const handle = statsDb();
  const { db } = handle;
  const days = daysBetween(firstDay, addDays(firstDay, n - 1));
  const tracks: SeededTrack[] = [];
  const episodes: SeededEpisode[] = [];
  let heldOut: StatsFixture["heldOut"] = null;
  let outage: StatsFixture["outage"] = null;

  const seeded = handle.sqlite.transaction(() => {
    const { dogA, dogB } = insertDogs(db);
    const door = addPreset(db, CAM1, "door");
    const zoneDoor = addZone(db, CAM1, "door", door);
    const zoneBed = addZone(db, CAM1, "bed", door);
    const zoneYard = addZone(db, CAM2, "yard", null);

    days.forEach((day, index) => {
      const t = (time: string) => at(day, time, tz);
      const { startMs: dayStart, endMs: dayEnd } = dayBounds(day, tz);
      const isHeldOut = index === heldOutDay;
      const isOutage = index === outageDay;
      const isCorrection = index === correctionDay;

      const dogTrack = (label: string, spec: DogTrackSpec, dogKey: number): SeededTrack => {
        const box = spec.box ?? DEFAULT_BOX;
        const segments = spec.segments ?? [
          { state: "walking" as const, startMs: spec.startMs, endMs: spec.endMs },
        ];
        const id = addDogTrack(db, { ...spec, box, segments, sampleStepMs: step });
        const row: SeededTrack = {
          id,
          label,
          day,
          cameraId: spec.cameraId,
          class: spec.class ?? "dog",
          startMs: spec.startMs,
          endMs: spec.endMs,
          dogKey,
          presetId: spec.presetId ?? null,
          segments,
          box,
        };
        tracks.push(row);
        return row;
      };
      const otherTrack = (
        label: string,
        cameraId: string,
        cls: "person" | "bird",
        startMs: number,
        endMs: number,
        presetId: number | null,
        box: Box,
      ) => {
        const id = addOtherTrack(db, {
          cameraId,
          class: cls,
          startMs,
          endMs,
          presetId,
          sampleStepMs: step,
          box,
        });
        const row: SeededTrack = {
          id,
          label,
          day,
          cameraId,
          class: cls,
          startMs,
          endMs,
          dogKey: null,
          presetId,
          segments: [],
          box,
        };
        tracks.push(row);
        return row;
      };
      const episode = (
        label: string,
        spec: EpisodeSpec & { endMs: number },
        extra: { counted?: boolean; dogKey?: number | null; chainRootId?: number } = {},
      ) => {
        const id = addEpisode(db, spec);
        const row: SeededEpisode = {
          id,
          label,
          day,
          cameraId: spec.cameraId,
          startMs: spec.startMs,
          endMs: spec.endMs,
          kind: spec.kind ?? "bark",
          barkCount: spec.barkCount ?? 0,
          counted: extra.counted ?? true,
          duplicate: spec.duplicateOfId != null,
          chainRootId: extra.chainRootId ?? id,
          dogKey: extra.dogKey ?? null,
        };
        episodes.push(row);
        return row;
      };

      if (isHeldOut) {
        const span = { cameraId: null, startMs: t("07:30"), endMs: t("09:00") };
        addHeldOutSpan(db, span);
        heldOut = { day, startMs: span.startMs, endMs: span.endMs };
      }

      // fake-1
      const t1 = dogTrack(
        "T1",
        {
          cameraId: CAM1,
          startMs: t("08:00"),
          endMs: t("08:30"),
          presetId: door,
          auto: { status: "dog", dogId: dogA },
          segments: [
            { state: "walking", startMs: t("08:00"), endMs: t("08:10"), meanSpeed: 0.5 },
            { state: "stationary", startMs: t("08:10"), endMs: t("08:25") },
            { state: "running", startMs: t("08:25"), endMs: t("08:30"), meanSpeed: 2 },
          ],
          box: { x: 0.1, y: 0.5, w: 0.1, h: 0.2 },
        },
        isHeldOut ? DOG_KEY_HIDDEN : dogA,
      );
      dogTrack(
        "T2",
        {
          cameraId: CAM1,
          startMs: t("08:05"),
          endMs: t("08:20"),
          presetId: door,
          auto: isHeldOut ? { status: "dog", dogId: dogA } : { status: "dog", dogId: dogB },
          correction: isHeldOut ? { kind: "dog", dogId: dogB } : null,
          segments: [{ state: "stationary", startMs: t("08:05"), endMs: t("08:20") }],
          box: { x: 0.6, y: 0.5, w: 0.1, h: 0.2 },
        },
        dogB,
      );
      dogTrack(
        "T4",
        {
          cameraId: CAM1,
          startMs: t("12:10"),
          endMs: t("12:15"),
          auto: { status: "dog", dogId: dogA },
        },
        dogA,
      );
      dogTrack(
        "T7",
        {
          cameraId: CAM1,
          class: "cat",
          startMs: t("17:00"),
          endMs: t("17:02"),
          auto: null,
          segments: [{ state: "stationary", startMs: t("17:00"), endMs: t("17:02") }],
          box: { x: 0.8, y: 0.1, w: 0.1, h: 0.1 },
        },
        DOG_KEY_OTHER_ANIMAL,
      );
      otherTrack("P1", CAM1, "person", t("08:15"), t("08:40"), door, {
        x: 0.3,
        y: 0.2,
        w: 0.1,
        h: 0.5,
      });

      const e1 = episode(
        "E1",
        {
          cameraId: CAM1,
          startMs: t("08:02:00"),
          endMs: t("08:02:30"),
          barkCount: 5,
          attribution: "visible",
          trackId: t1.id,
        },
        { dogKey: t1.dogKey },
      );
      const e3 = episode("E3", {
        cameraId: CAM1,
        startMs: t("21:00:00"),
        endMs: t("21:05:00"),
        barkCount: 40,
        endReason: "max_duration",
      });
      episode(
        "E4",
        {
          cameraId: CAM1,
          startMs: t("21:05:00"),
          endMs: t("21:07:00"),
          barkCount: 10,
          continuationOfId: e3.id,
        },
        { chainRootId: e3.id },
      );
      episode(
        "E5",
        {
          cameraId: CAM1,
          startMs: t("22:00:00"),
          endMs: t("22:00:10"),
          barkCount: 2,
          review: "rejected",
        },
        { counted: false },
      );

      addZoneVisit(db, {
        zoneId: zoneDoor,
        cameraId: CAM1,
        dogId: dogA,
        firstTrackId: t1.id,
        enterMs: t("08:00"),
        exitMs: t("08:10"),
      });
      addZoneVisit(db, {
        zoneId: zoneBed,
        cameraId: CAM1,
        dogId: dogA,
        firstTrackId: t1.id,
        enterMs: t("08:10"),
        exitMs: t("08:25"),
        fromZoneId: zoneDoor,
      });

      // fake-2
      let t3: SeededTrack | null = null;
      if (!isOutage) {
        t3 = dogTrack(
          "T3",
          {
            cameraId: CAM2,
            startMs: t("12:00"),
            endMs: t("12:20"),
            auto: { status: "dog", dogId: dogA },
            box: { x: 0.5, y: 0.7, w: 0.1, h: 0.1 },
          },
          dogA,
        );
      }
      const t5 = dogTrack(
        "T5",
        {
          cameraId: CAM2,
          startMs: t("15:00"),
          endMs: t("15:05"),
          auto: { status: "unknown" },
          correction: isCorrection ? { kind: "dog", dogId: dogB } : null,
        },
        isCorrection ? dogB : DOG_KEY_UNKNOWN,
      );
      dogTrack(
        "T6",
        { cameraId: CAM2, startMs: t("16:00"), endMs: t("16:04"), auto: { status: "not_ours" } },
        DOG_KEY_OTHER_ANIMAL,
      );
      dogTrack(
        "T8",
        { cameraId: CAM2, startMs: t("18:00"), endMs: t("18:01"), auto: null },
        DOG_KEY_UNKNOWN,
      );
      otherTrack("B1", CAM2, "bird", t("16:02"), t("16:03"), null, {
        x: 0.2,
        y: 0.2,
        w: 0.05,
        h: 0.05,
      });

      episode(
        "E2",
        {
          cameraId: CAM2,
          startMs: t("08:02:05"),
          endMs: t("08:02:25"),
          barkCount: 4,
          attribution: "other_camera",
          trackId: t1.id,
          duplicateOfId: e1.id,
        },
        { dogKey: t1.dogKey },
      );
      const e6 = episode(
        "E6",
        { cameraId: CAM2, startMs: t("22:30:00"), endMs: t("22:30:20"), barkCount: 3 },
        { counted: false },
      );
      addAudioLabel(db, e6.id, {
        cameraId: CAM2,
        startMs: e6.startMs,
        endMs: e6.endMs,
        label: "not_dog",
      });
      if (t3 !== null) {
        episode(
          "E7",
          {
            cameraId: CAM2,
            startMs: t("12:05:00"),
            endMs: t("12:05:40"),
            kind: "howl",
            barkCount: null,
            attribution: "visible",
            trackId: t3.id,
          },
          { dogKey: t3.dogKey },
        );
      }
      addZoneVisit(db, {
        zoneId: zoneYard,
        cameraId: CAM2,
        dogId: null,
        firstTrackId: t5.id,
        enterMs: t("15:00"),
        exitMs: t("15:05"),
      });

      // Coverage and health
      for (const cameraId of CAMERAS) {
        const out = isOutage && cameraId === CAM2 ? { start: t("11:00"), end: t("13:00") } : null;
        const pieces =
          out === null
            ? [{ start: dayStart, end: dayEnd, ok: true }]
            : [
                { start: dayStart, end: out.start, ok: true },
                { start: out.start, end: out.end, ok: false },
                { start: out.end, end: dayEnd, ok: true },
              ];
        for (const p of pieces) {
          addCoverage(db, "analytics", {
            cameraId,
            startMs: p.start,
            endMs: p.end,
            state: p.ok ? "analysing" : "stream_error",
          });
          addCoverage(db, "audio", {
            cameraId,
            startMs: p.start,
            endMs: p.end,
            state: p.ok ? "listening" : "stream_error",
          });
          if (options.health !== false)
            addHealth(handle, cameraId, p.start, p.end, p.ok ? "online" : "offline");
        }
        if (out !== null) outage = { day, cameraId, startMs: out.start, endMs: out.end };
      }
      if (options.health !== false) {
        addHealth(handle, CAM1, t("03:00"), t("03:10"), "offline", ["main"]);
        addHealth(handle, CAM1, t("03:00"), t("03:10"), "online", ["sub"]);
      }
    });
    return { dogA, dogB, door, zoneDoor, zoneBed, zoneYard };
  })();

  const range = {
    startMs: dayBounds(days[0] as DayKey, tz).startMs,
    endMs: dayBounds(days[days.length - 1] as DayKey, tz).endMs,
  };
  const find = <T extends { label: string; day: DayKey }>(
    list: T[],
    label: string,
    day: DayKey,
  ): T => {
    const hit = list.find((r) => r.label === label && r.day === day);
    if (hit === undefined) throw new Error(`fixture has no ${label} on ${day}`);
    return hit;
  };
  return {
    handle,
    db,
    tz,
    days,
    dogA: seeded.dogA,
    dogB: seeded.dogB,
    presets: { door: seeded.door },
    zones: { door: seeded.zoneDoor, bed: seeded.zoneBed, yard: seeded.zoneYard },
    tracks,
    episodes,
    heldOut,
    outage,
    range,
    ctx: (nowMs = range.endMs + 3_600_000, horizons = OPEN_HORIZONS) => ({
      timezone: tz,
      nowMs,
      horizons,
      night: DEFAULT_NIGHT,
    }),
    track: (label, day) => find(tracks, label, day),
    episode: (label, day) => find(episodes, label, day),
  };
}

// ---------------------------------------------------------------------------------------------
// Readers for assertions

export type MinuteSums = Record<
  | "rows"
  | "visibleMs"
  | "activeMs"
  | "runningMs"
  | "restingMs"
  | "distanceBl"
  | "barkMs"
  | "barkEpisodes"
  | "barkCount"
  | "onlineMs"
  | "analysedMs"
  | "listeningMs"
  | "personMs"
  | "otherAnimalMs"
  | "dogPersonMs"
  | "togetherMs",
  number
>;

/** Sums of rollup_minute rows of one camera and dog_key over [fromMs, toMs). */
export function minuteSums(
  db: Db,
  cameraId: string,
  dogKey: number,
  fromMs: number,
  toMs: number,
): MinuteSums {
  const s = (c: AnySQLiteColumn) => sql<number>`coalesce(sum(${c}), 0)`;
  const row = db
    .select({
      rows: sql<number>`count(*)`,
      visibleMs: s(rollupMinute.visibleMs),
      activeMs: s(rollupMinute.activeMs),
      runningMs: s(rollupMinute.runningMs),
      restingMs: s(rollupMinute.restingMs),
      distanceBl: s(rollupMinute.distanceBl),
      barkMs: s(rollupMinute.barkMs),
      barkEpisodes: s(rollupMinute.barkEpisodes),
      barkCount: s(rollupMinute.barkCount),
      onlineMs: s(rollupMinute.onlineMs),
      analysedMs: s(rollupMinute.analysedMs),
      listeningMs: s(rollupMinute.listeningMs),
      personMs: s(rollupMinute.personMs),
      otherAnimalMs: s(rollupMinute.otherAnimalMs),
      dogPersonMs: s(rollupMinute.dogPersonMs),
      togetherMs: s(rollupMinute.togetherMs),
    })
    .from(rollupMinute)
    .where(
      and(
        eq(rollupMinute.cameraId, cameraId),
        eq(rollupMinute.dogKey, dogKey),
        gte(rollupMinute.minuteMs, fromMs),
        lt(rollupMinute.minuteMs, toMs),
      ),
    )
    .get();
  const out = {} as MinuteSums;
  for (const [k, v] of Object.entries(row ?? {})) out[k as keyof MinuteSums] = Number(v);
  return out;
}

/** One rollup_day row (undefined when absent). */
export function dayRow(db: Db, day: DayKey, cameraKey: string, dogKey: number) {
  return db
    .select()
    .from(rollupDay)
    .where(
      and(eq(rollupDay.day, day), eq(rollupDay.cameraKey, cameraKey), eq(rollupDay.dogKey, dogKey)),
    )
    .get();
}

/** Distinct dog_keys present in rollup_day of a day (any camera key), ascending. */
export function dayDogKeys(db: Db, day: DayKey): number[] {
  return db
    .selectDistinct({ k: rollupDay.dogKey })
    .from(rollupDay)
    .where(eq(rollupDay.day, day))
    .orderBy(rollupDay.dogKey)
    .all()
    .map((r) => r.k);
}

/** Distinct dog_keys present in rollup_minute over [fromMs, toMs) (any camera), ascending. */
export function minuteDogKeys(db: Db, fromMs: number, toMs: number): number[] {
  return db
    .selectDistinct({ k: rollupMinute.dogKey })
    .from(rollupMinute)
    .where(and(gte(rollupMinute.minuteMs, fromMs), lt(rollupMinute.minuteMs, toMs)))
    .orderBy(rollupMinute.dogKey)
    .all()
    .map((r) => r.k);
}
