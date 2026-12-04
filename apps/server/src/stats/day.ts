// rollup_day builder (design-2 s2, design-3 s3.1/3.4, design-4 s4.1-4.6): recomputes every row of
// one local day from the source tables in ONE transaction (DELETE the day + INSERT). Rows per
// camera and for the household merge '*'; the '*' rows merge cameras by INTERVAL UNION, so a dog
// seen by two cameras at once counts once. Rule P3: a column group whose source is past its
// horizon for the day is not recomputed; the stored values are carried over and the group's
// horizon_flags bit is set.
import {
  BARK_KINDS,
  CAMERA_KEY_ALL,
  cameras,
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_UNKNOWN,
  rollupDay,
  trackIdentities,
  tracks,
  zoneVisits,
} from "@doggodash/db";
import { and, eq, gte, inArray, lt, min, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { DOG_GROUP, heldOutAt } from "../identity/queries.js";
import {
  atLeast,
  clip,
  type Interval,
  intersect,
  longestRun,
  normalize,
  totalMs,
  union,
} from "./intervals.js";
import {
  analysedIn,
  type BarkKind,
  type Conn,
  dogKeySql,
  episodesIn,
  listeningIn,
  onlineIn,
  type SourceEpisode,
  segmentsIn,
  trackSpansIn,
} from "./sources.js";
import { type DayKey, dayBounds, HOUR_MS, hourlyCount, hourlyMs } from "./time.js";
import { HORIZON_FLAG, type Horizons, type StatsContext } from "./types.js";

/** Stationary stretches at most this far apart (across tracks and cameras) are one rest. */
export const REST_BRIDGE_MS = 60_000;
/**
 * A bout (a continuation chain) belongs to the day its root starts on; members up to this long
 * after the day's end still count towards it.
 */
export const BOUT_CHAIN_SLACK_MS = 6 * HOUR_MS;
/** Rows per INSERT statement (about 35 columns each). */
const INSERT_ROWS = 100;

/**
 * Column groups of rollup_day, each derived from one source with its own horizon:
 * - activity: activity_segments, tracks and zone_visits (visible..last active, person / other
 *   animal / dog+person / together, pairs, zones, the visible/active/resting hourly arrays);
 * - barks: bark_episodes (totals, longest bout, kinds, the bark hourly arrays);
 * - health: stream_health (online_ms, and expected_ms that uptime is measured against);
 * - analysed / listening: analytics_coverage / audio_coverage;
 * - quality: tracks and track_identities (tracks, identified, unknown, hidden, corrections);
 * - identity: the embeddings count, which follows the 30-day embedding prune (identity/prune.ts
 *   deletes embeddings with the samples, and a re-identification then rewrites the counter).
 */
export const DAY_GROUPS = [
  "activity",
  "barks",
  "health",
  "analysed",
  "listening",
  "quality",
  "identity",
] as const;
export type DayGroup = (typeof DAY_GROUPS)[number];

/** horizon_flags bit of each day group (analysed and listening share coverage). */
export const DAY_GROUP_FLAG: Readonly<Record<DayGroup, number>> = {
  activity: HORIZON_FLAG.activity,
  barks: HORIZON_FLAG.barks,
  health: HORIZON_FLAG.health,
  analysed: HORIZON_FLAG.coverage,
  listening: HORIZON_FLAG.coverage,
  quality: HORIZON_FLAG.quality,
  identity: HORIZON_FLAG.quality,
};

/** First instant from which each day group's source is complete. */
export function dayGroupHorizon(group: DayGroup, h: Horizons): number {
  switch (group) {
    case "identity":
      // Embeddings are pruned with the samples (sampleRetentionDays): the heat horizon.
      return Math.max(h.quality, h.heat);
    default:
      return h[group];
  }
}

export type BarkKindsMs = Record<BarkKind, number>;
export interface HourlyJson {
  visibleMs: number[];
  activeMs: number[];
  restingMs: number[];
  barkMs: number[];
  barkEpisodes: number[];
}
export type ZonesJson = Record<
  string,
  { visits: number; dwellMs: number; transitionsFrom: Record<string, number> }
>;

/** One rollup_day row's values with its JSON columns parsed. */
export interface DayValues {
  visibleMs: number;
  activeMs: number;
  runningMs: number;
  restingMs: number;
  distanceBl: number;
  longestRestMs: number;
  longestRestStartMs: number | null;
  firstActiveMs: number | null;
  lastActiveMs: number | null;
  barkMs: number;
  barkEpisodes: number;
  barkCount: number;
  longestBoutMs: number;
  longestBoutEpisodeId: number | null;
  longestBoutCameraId: string | null;
  longestBoutStartMs: number | null;
  kinds: BarkKindsMs | null;
  personMs: number;
  otherAnimalMs: number;
  dogPersonMs: number;
  togetherMs: number;
  pairs: Record<string, number> | null;
  zones: ZonesJson | null;
  hourly: HourlyJson | null;
  expectedMs: number;
  onlineMs: number;
  analysedMs: number;
  listeningMs: number;
  tracks: number;
  tracksIdentified: number;
  tracksUnknown: number;
  tracksHidden: number;
  corrections: number;
  embeddings: number;
}

type ScalarKey = Exclude<keyof DayValues, "hourly">;

/** The columns of each group (the hourly JSON is split by HOURLY_GROUP). */
const GROUP_FIELDS: Readonly<Record<DayGroup, readonly ScalarKey[]>> = {
  activity: [
    "visibleMs",
    "activeMs",
    "runningMs",
    "restingMs",
    "distanceBl",
    "longestRestMs",
    "longestRestStartMs",
    "firstActiveMs",
    "lastActiveMs",
    "personMs",
    "otherAnimalMs",
    "dogPersonMs",
    "togetherMs",
    "pairs",
    "zones",
  ],
  barks: [
    "barkMs",
    "barkEpisodes",
    "barkCount",
    "longestBoutMs",
    "longestBoutEpisodeId",
    "longestBoutCameraId",
    "longestBoutStartMs",
    "kinds",
  ],
  health: ["expectedMs", "onlineMs"],
  analysed: ["analysedMs"],
  listening: ["listeningMs"],
  quality: ["tracks", "tracksIdentified", "tracksUnknown", "tracksHidden", "corrections"],
  identity: ["embeddings"],
};

const HOURLY_GROUP: Readonly<Record<keyof HourlyJson, DayGroup>> = {
  visibleMs: "activity",
  activeMs: "activity",
  restingMs: "activity",
  barkMs: "barks",
  barkEpisodes: "barks",
};

const zeros24 = () => new Array<number>(24).fill(0);

function emptyHourly(): HourlyJson {
  return {
    visibleMs: zeros24(),
    activeMs: zeros24(),
    restingMs: zeros24(),
    barkMs: zeros24(),
    barkEpisodes: zeros24(),
  };
}

export function emptyKinds(): BarkKindsMs {
  return Object.fromEntries(BARK_KINDS.map((k) => [k, 0])) as BarkKindsMs;
}

function emptyValues(): DayValues {
  return {
    visibleMs: 0,
    activeMs: 0,
    runningMs: 0,
    restingMs: 0,
    distanceBl: 0,
    longestRestMs: 0,
    longestRestStartMs: null,
    firstActiveMs: null,
    lastActiveMs: null,
    barkMs: 0,
    barkEpisodes: 0,
    barkCount: 0,
    longestBoutMs: 0,
    longestBoutEpisodeId: null,
    longestBoutCameraId: null,
    longestBoutStartMs: null,
    kinds: null,
    personMs: 0,
    otherAnimalMs: 0,
    dogPersonMs: 0,
    togetherMs: 0,
    pairs: null,
    zones: null,
    hourly: null,
    expectedMs: 0,
    onlineMs: 0,
    analysedMs: 0,
    listeningMs: 0,
    tracks: 0,
    tracksIdentified: 0,
    tracksUnknown: 0,
    tracksHidden: 0,
    corrections: 0,
    embeddings: 0,
  };
}

const rowKey = (cameraKey: string, dogKey: number) => `${cameraKey}\u0000${dogKey}`;
const splitKey = (key: string): [string, number] => {
  const i = key.indexOf("\u0000");
  return [key.slice(0, i), Number(key.slice(i + 1))];
};

// ---------------------------------------------------------------------------------------------
// Computation

/** An activity segment clipped to the day. */
interface Seg {
  cameraId: string;
  start: number;
  end: number;
  state: "stationary" | "walking" | "running";
  speed: number;
}

/**
 * Distance (body lengths) of moving segments, merged like the visible time: at each instant the
 * per-camera speeds are summed (one camera's rows match rollup_minute), and across cameras the
 * largest one counts, so a dog moving in front of two cameras is not counted twice.
 */
export function unionDistance(segs: readonly Seg[]): number {
  const edges: Array<{ t: number; cam: string; speed: number }> = [];
  for (const s of segs) {
    if (s.state === "stationary" || !(s.end > s.start) || !(s.speed > 0)) continue;
    edges.push({ t: s.start, cam: s.cameraId, speed: s.speed });
    edges.push({ t: s.end, cam: s.cameraId, speed: -s.speed });
  }
  edges.sort((a, b) => a.t - b.t);
  const perCam = new Map<string, number>();
  let total = 0;
  let prev = Number.NaN;
  let i = 0;
  while (i < edges.length) {
    const t = (edges[i] as { t: number }).t;
    if (!Number.isNaN(prev) && t > prev) {
      let best = 0;
      for (const v of perCam.values()) if (v > best) best = v;
      total += (best * (t - prev)) / 1000;
    }
    while (i < edges.length && (edges[i] as { t: number }).t === t) {
      const e = edges[i] as { cam: string; speed: number };
      perCam.set(e.cam, (perCam.get(e.cam) ?? 0) + e.speed);
      i++;
    }
    prev = t;
  }
  return total;
}

/** Activity columns of one row from its clipped segments. */
function activityOf(
  segs: readonly Seg[],
  day: DayKey,
  tz: string,
): Omit<Partial<DayValues>, "hourly"> & {
  hourly: Pick<HourlyJson, "visibleMs" | "activeMs" | "restingMs">;
} {
  const iv = (pred: (s: Seg) => boolean) =>
    normalize(segs.filter(pred).map((s) => ({ start: s.start, end: s.end })));
  const visible = iv(() => true);
  const active = iv((s) => s.state !== "stationary");
  const running = iv((s) => s.state === "running");
  const resting = iv((s) => s.state === "stationary");
  const rest = longestRun(resting, REST_BRIDGE_MS);
  return {
    visibleMs: totalMs(visible),
    activeMs: totalMs(active),
    runningMs: totalMs(running),
    restingMs: totalMs(resting),
    distanceBl: unionDistance(segs),
    longestRestMs: rest === null ? 0 : rest.end - rest.start,
    longestRestStartMs: rest === null ? null : rest.start,
    firstActiveMs: active[0]?.start ?? null,
    lastActiveMs: active[active.length - 1]?.end ?? null,
    hourly: {
      visibleMs: hourlyMs(visible, day, tz),
      activeMs: hourlyMs(active, day, tz),
      restingMs: hourlyMs(resting, day, tz),
    },
  };
}

interface Bout {
  ms: number;
  episodeId: number;
  cameraId: string;
  startMs: number;
}

/** Bark columns of one row from its (non-duplicate) episodes; `chains` maps episode -> root. */
function barksOf(
  episodes: readonly SourceEpisode[],
  chainRoot: ReadonlyMap<number, SourceEpisode>,
  day: DayKey,
  tz: string,
  startMs: number,
  endMs: number,
): Omit<Partial<DayValues>, "hourly"> & { hourly: Pick<HourlyJson, "barkMs" | "barkEpisodes"> } {
  const inDay = episodes.filter((e) => e.endMs > startMs && e.startMs < endMs);
  const intervals = clip(
    inDay.map((e) => ({ start: e.startMs, end: e.endMs })),
    startMs,
    endMs,
  );
  const started = inDay.filter((e) => e.startMs >= startMs);
  const kinds = emptyKinds();
  for (const e of inDay) {
    kinds[e.kind] += Math.min(e.endMs, endMs) - Math.max(e.startMs, startMs);
  }
  // Bouts: the members of each chain whose root starts today (the row's own members only).
  const bouts = new Map<number, Bout>();
  for (const e of episodes) {
    const root = chainRoot.get(e.id) ?? e;
    if (root.startMs < startMs || root.startMs >= endMs) continue;
    const b = bouts.get(root.id);
    if (b === undefined) {
      bouts.set(root.id, {
        ms: e.endMs - e.startMs,
        episodeId: e.id,
        cameraId: e.cameraId,
        startMs: e.startMs,
      });
    } else {
      b.ms += e.endMs - e.startMs;
    }
  }
  let longest: Bout | null = null;
  for (const b of bouts.values()) {
    if (
      longest === null ||
      b.ms > longest.ms ||
      (b.ms === longest.ms && b.startMs < longest.startMs)
    )
      longest = b;
  }
  return {
    barkMs: totalMs(intervals),
    barkEpisodes: started.length,
    barkCount: started.reduce((n, e) => n + e.barkCount, 0),
    longestBoutMs: longest?.ms ?? 0,
    longestBoutEpisodeId: longest?.episodeId ?? null,
    longestBoutCameraId: longest?.cameraId ?? null,
    longestBoutStartMs: longest?.startMs ?? null,
    kinds,
    hourly: {
      barkMs: hourlyMs(intervals, day, tz),
      barkEpisodes: hourlyCount(
        started.map((e) => e.startMs),
        day,
        tz,
      ),
    },
  };
}

interface CameraInfo {
  id: string;
  enabled: boolean;
}

/** Cameras that existed on the day (not archived before it started). */
function camerasOf(conn: Conn, dayStart: number): CameraInfo[] {
  return conn
    .select({ id: cameras.id, enabled: cameras.enabled, archivedMs: cameras.archivedMs })
    .from(cameras)
    .orderBy(cameras.id)
    .all()
    .filter((c) => c.archivedMs === null || c.archivedMs > dayStart)
    .map((c) => ({ id: c.id, enabled: Boolean(c.enabled) }));
}

/** Zone visits entered on the day, with the dog_key rule (dog_id NULL: -1; held out: -2). */
function zoneVisitsOf(conn: Conn, startMs: number, endMs: number) {
  const ft = alias(tracks, "ft");
  const fti = alias(trackIdentities, "fti");
  return conn
    .select({
      zoneId: zoneVisits.zoneId,
      cameraId: zoneVisits.cameraId,
      fromZoneId: zoneVisits.fromZoneId,
      dwellMs: zoneVisits.dwellMs,
      dogKey: sql<number>`(CASE
        WHEN ${zoneVisits.dogId} IS NULL THEN ${DOG_KEY_UNKNOWN}
        WHEN ${fti.correction} IS NULL
          AND ${heldOutAt(zoneVisits.cameraId, sql`coalesce(${ft.startMs}, ${zoneVisits.enterMs})`)}
          THEN ${DOG_KEY_HIDDEN}
        ELSE ${zoneVisits.dogId} END)`,
    })
    .from(zoneVisits)
    .leftJoin(ft, eq(ft.id, zoneVisits.firstTrackId))
    .leftJoin(fti, eq(fti.trackId, ft.id))
    .where(and(gte(zoneVisits.enterMs, startMs), lt(zoneVisits.enterMs, endMs)))
    .all()
    .map((r) => ({ ...r, dogKey: Number(r.dogKey) }));
}

/** Dog-group tracks that started on the day, for the quality columns. */
function qualityTracksOf(conn: Conn, startMs: number, endMs: number) {
  return conn
    .select({
      cameraId: tracks.cameraId,
      dogKey: dogKeySql(),
      corrected: sql<number>`(${trackIdentities.correction} IS NOT NULL)`,
      embeddings: sql<number>`coalesce(${trackIdentities.embeddings}, 0)`,
    })
    .from(tracks)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(
      and(
        gte(tracks.startMs, startMs),
        lt(tracks.startMs, endMs),
        inArray(tracks.class, DOG_GROUP),
      ),
    )
    .all()
    .map((r) => ({
      cameraId: r.cameraId,
      dogKey: Number(r.dogKey),
      corrected: Boolean(r.corrected),
      embeddings: Number(r.embeddings),
    }));
}

/** Freshly computed rows of the rebuildable groups, keyed by rowKey. */
function compute(
  conn: Conn,
  day: DayKey,
  ctx: StatsContext,
  groups: ReadonlySet<DayGroup>,
  cams: readonly CameraInfo[],
): Map<string, DayValues> {
  const tz = ctx.timezone;
  const { startMs, endMs, lengthMs } = dayBounds(day, tz);
  const rows = new Map<string, DayValues>();
  const row = (cameraKey: string, dogKey: number): DayValues => {
    const k = rowKey(cameraKey, dogKey);
    let r = rows.get(k);
    if (r === undefined) {
      r = emptyValues();
      rows.set(k, r);
    }
    return r;
  };
  const cameraKeys = [...cams.map((c) => c.id), CAMERA_KEY_ALL];
  for (const c of cameraKeys) row(c, DOG_KEY_HOUSEHOLD);
  const hourlyOf = (r: DayValues) => {
    if (r.hourly === null) r.hourly = emptyHourly();
    return r.hourly;
  };

  if (groups.has("activity")) {
    // Segments per (camera key, dog key); household 0 = every dog-group key but other animals.
    const segsBy = new Map<string, Seg[]>();
    const push = (cameraKey: string, dogKey: number, s: Seg) => {
      const k = rowKey(cameraKey, dogKey);
      const list = segsBy.get(k);
      if (list === undefined) segsBy.set(k, [s]);
      else list.push(s);
    };
    const persons = new Map<string, Interval[]>();
    const others = new Map<string, Interval[]>();
    const dogPerson = new Map<string, Interval[]>();
    const knownAll = new Map<number, Interval[]>();
    for (const cam of cams) {
      const all: Interval[] = [];
      const other: Interval[] = [];
      const known = new Map<number, Interval[]>();
      for (const src of segmentsIn(conn, cam.id, startMs, endMs)) {
        const start = Math.max(src.startMs, startMs);
        const end = Math.min(src.endMs, endMs);
        if (!(end > start)) continue;
        const s: Seg = { cameraId: cam.id, start, end, state: src.state, speed: src.meanSpeed };
        const iv = { start, end };
        for (const cameraKey of [cam.id, CAMERA_KEY_ALL]) {
          push(cameraKey, src.dogKey, s);
          if (src.dogKey !== DOG_KEY_OTHER_ANIMAL) push(cameraKey, DOG_KEY_HOUSEHOLD, s);
        }
        all.push(iv);
        if (src.dogKey === DOG_KEY_OTHER_ANIMAL) other.push(iv);
        if (src.dogKey > 0) {
          for (const m of [known, knownAll]) {
            const list = m.get(src.dogKey);
            if (list === undefined) m.set(src.dogKey, [iv]);
            else list.push(iv);
          }
        }
      }
      const spans = trackSpansIn(conn, cam.id, ["person", "bird"], startMs, endMs);
      const person = clip(
        spans.filter((t) => t.class === "person").map((t) => ({ start: t.startMs, end: t.endMs })),
        startMs,
        endMs,
      );
      const bird = clip(
        spans.filter((t) => t.class === "bird").map((t) => ({ start: t.startMs, end: t.endMs })),
        startMs,
        endMs,
      );
      const camOther = union(other, bird);
      const camDogPerson = intersect(union(all), person);
      persons.set(cam.id, person);
      others.set(cam.id, camOther);
      dogPerson.set(cam.id, camDogPerson);
      const r = row(cam.id, DOG_KEY_HOUSEHOLD);
      r.personMs = totalMs(person);
      r.otherAnimalMs = totalMs(camOther);
      r.dogPersonMs = totalMs(camDogPerson);
      r.togetherMs = totalMs(atLeast([...known.values()], 2));
    }
    const all = row(CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    all.personMs = totalMs(union(...persons.values()));
    all.otherAnimalMs = totalMs(union(...others.values()));
    all.dogPersonMs = totalMs(union(...dogPerson.values()));
    all.togetherMs = totalMs(atLeast([...knownAll.values()], 2));
    const dogIds = [...knownAll.keys()].sort((a, b) => a - b);
    const pairs: Record<string, number> = {};
    for (let i = 0; i < dogIds.length; i++) {
      for (let j = i + 1; j < dogIds.length; j++) {
        const a = dogIds[i] as number;
        const b = dogIds[j] as number;
        const ms = totalMs(intersect(knownAll.get(a) as Interval[], knownAll.get(b) as Interval[]));
        if (ms > 0) pairs[`${a}-${b}`] = ms;
      }
    }
    all.pairs = pairs;

    for (const [k, segs] of segsBy) {
      const [cameraKey, dogKey] = splitKey(k);
      const r = row(cameraKey, dogKey);
      const { hourly, ...values } = activityOf(segs, day, tz);
      Object.assign(r, values);
      Object.assign(hourlyOf(r), hourly);
    }
    // Household distance is the sum over its dog keys (two dogs moving at once both count).
    for (const cameraKey of cameraKeys) {
      let sum = 0;
      for (const [k, r] of rows) {
        const [ck, dk] = splitKey(k);
        if (ck === cameraKey && dk !== DOG_KEY_HOUSEHOLD && dk !== DOG_KEY_OTHER_ANIMAL)
          sum += r.distanceBl;
      }
      row(cameraKey, DOG_KEY_HOUSEHOLD).distanceBl = sum;
    }

    // Zones: per camera and '*', per dog key and merged under household 0.
    for (const v of zoneVisitsOf(conn, startMs, endMs)) {
      for (const cameraKey of [v.cameraId, CAMERA_KEY_ALL]) {
        for (const dogKey of new Set([v.dogKey, DOG_KEY_HOUSEHOLD])) {
          const r = row(cameraKey, dogKey);
          const zones = r.zones ?? {};
          r.zones = zones;
          const id = String(v.zoneId);
          const z = zones[id] ?? { visits: 0, dwellMs: 0, transitionsFrom: {} };
          zones[id] = z;
          z.visits += 1;
          z.dwellMs += v.dwellMs;
          if (v.fromZoneId !== null) {
            const from = String(v.fromZoneId);
            z.transitionsFrom[from] = (z.transitionsFrom[from] ?? 0) + 1;
          }
        }
      }
    }
  }

  if (groups.has("barks")) {
    // Duplicates are another camera's copy of the same sound: never counted.
    const episodes = episodesIn(conn, null, startMs, endMs + BOUT_CHAIN_SLACK_MS).filter(
      (e) => e.duplicateOfId === null,
    );
    const byId = new Map(episodes.map((e) => [e.id, e]));
    const chainRoot = new Map<number, SourceEpisode>();
    for (const e of episodes) {
      let root = e;
      const seen = new Set<number>();
      while (root.continuationOfId !== null && !seen.has(root.id)) {
        seen.add(root.id);
        const parent = byId.get(root.continuationOfId);
        if (parent === undefined) break;
        root = parent;
      }
      chainRoot.set(e.id, root);
    }
    const by = new Map<string, SourceEpisode[]>();
    const add = (cameraKey: string, dogKey: number, e: SourceEpisode) => {
      const k = rowKey(cameraKey, dogKey);
      const list = by.get(k);
      if (list === undefined) by.set(k, [e]);
      else list.push(e);
    };
    for (const e of episodes) {
      for (const cameraKey of [e.cameraId, CAMERA_KEY_ALL]) {
        add(cameraKey, DOG_KEY_HOUSEHOLD, e);
        if (e.dogKey !== null && e.dogKey !== DOG_KEY_HOUSEHOLD) add(cameraKey, e.dogKey, e);
      }
    }
    for (const [k, list] of by) {
      const [cameraKey, dogKey] = splitKey(k);
      const values = barksOf(list, chainRoot, day, tz, startMs, endMs);
      // An episode that only overlaps the day's last minutes of a previous chain adds nothing.
      const r = rows.get(k);
      if (r === undefined && values.barkMs === 0 && values.barkEpisodes === 0) continue;
      const target = r ?? row(cameraKey, dogKey);
      const { hourly, ...rest } = values;
      Object.assign(target, rest);
      Object.assign(hourlyOf(target), hourly);
    }
    for (const r of rows.values()) if (r.kinds === null) r.kinds = emptyKinds();
  }

  const coverage = (
    group: "health" | "analysed" | "listening",
    field: "onlineMs" | "analysedMs" | "listeningMs",
    read: (conn: Conn, cameraId: string, from: number, to: number) => Interval[],
  ) => {
    if (!groups.has(group)) return;
    let sum = 0;
    for (const cam of cams) {
      const ms = totalMs(read(conn, cam.id, startMs, endMs));
      row(cam.id, DOG_KEY_HOUSEHOLD)[field] = ms;
      sum += ms;
    }
    row(CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD)[field] = sum;
  };
  coverage("health", "onlineMs", onlineIn);
  coverage("analysed", "analysedMs", analysedIn);
  coverage("listening", "listeningMs", listeningIn);
  if (groups.has("health")) {
    let sum = 0;
    for (const cam of cams) {
      const ms = cam.enabled ? lengthMs : 0;
      row(cam.id, DOG_KEY_HOUSEHOLD).expectedMs = ms;
      sum += ms;
    }
    row(CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD).expectedMs = sum;
  }

  if (groups.has("quality") || groups.has("identity")) {
    for (const t of qualityTracksOf(conn, startMs, endMs)) {
      for (const cameraKey of [t.cameraId, CAMERA_KEY_ALL]) {
        const r = row(cameraKey, DOG_KEY_HOUSEHOLD);
        r.tracks += 1;
        if (t.dogKey > 0) r.tracksIdentified += 1;
        else if (t.dogKey === DOG_KEY_UNKNOWN) r.tracksUnknown += 1;
        else if (t.dogKey === DOG_KEY_HIDDEN) r.tracksHidden += 1;
        if (t.corrected) r.corrections += 1;
        r.embeddings += t.embeddings;
      }
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Stored rows, carry-over and write

type StoredRow = typeof rollupDay.$inferSelect;

function parseJson<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function fromStored(r: StoredRow): DayValues {
  const v = emptyValues();
  for (const k of Object.keys(v) as (keyof DayValues)[]) {
    if (k === "kinds" || k === "pairs" || k === "zones" || k === "hourly") continue;
    (v as unknown as Record<string, unknown>)[k] = r[k];
  }
  v.kinds = parseJson<BarkKindsMs>(r.kinds);
  v.pairs = parseJson<Record<string, number>>(r.pairs);
  v.zones = parseJson<ZonesJson>(r.zones);
  v.hourly = parseJson<HourlyJson>(r.hourly);
  return v;
}

/** The stored rollup_day rows of a day, keyed by rowKey (JSON parsed). */
export function storedDay(
  conn: Conn,
  day: DayKey,
): Map<string, DayValues & { horizonFlags: number }> {
  const out = new Map<string, DayValues & { horizonFlags: number }>();
  for (const r of conn.select().from(rollupDay).where(eq(rollupDay.day, day)).all()) {
    out.set(rowKey(r.cameraKey, r.dogKey), { ...fromStored(r), horizonFlags: r.horizonFlags });
  }
  return out;
}

/** `fresh` with the kept groups' values taken from `old` (zeros/null where there is none). */
function carryOver(
  fresh: DayValues | undefined,
  old: DayValues | undefined,
  kept: readonly DayGroup[],
): DayValues {
  const out = { ...(fresh ?? emptyValues()) };
  const blank = emptyValues();
  for (const g of kept) {
    for (const f of GROUP_FIELDS[g]) {
      (out as unknown as Record<string, unknown>)[f] = (old ?? blank)[f];
    }
  }
  const keptHourly = (Object.keys(HOURLY_GROUP) as (keyof HourlyJson)[]).filter((h) =>
    kept.includes(HOURLY_GROUP[h]),
  );
  if (keptHourly.length > 0 && (out.hourly !== null || old?.hourly)) {
    const hourly = { ...(out.hourly ?? emptyHourly()) };
    for (const h of keptHourly) {
      const stored = old?.hourly?.[h];
      hourly[h] = Array.isArray(stored) && stored.length === 24 ? [...stored] : zeros24();
    }
    out.hourly = hourly;
  }
  return out;
}

/** A dog row is stored only while it holds something. */
function holdsSomething(v: DayValues): boolean {
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === "number" && x !== 0 && !k.endsWith("StartMs") && !k.endsWith("ActiveMs"))
      return true;
  }
  return (
    (v.zones !== null && Object.keys(v.zones).length > 0) ||
    (v.pairs !== null && Object.keys(v.pairs).length > 0)
  );
}

const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

/** Groups whose dog rows carry identities (a held-out span changes them). */
const IDENTITY_GROUPS: readonly DayGroup[] = ["activity", "barks"];

/** min(built_ms) of a day's stored rows, null when it has none. */
function storedBuiltMs(conn: Conn, day: DayKey): number | null {
  const r = conn
    .select({ ms: min(rollupDay.builtMs) })
    .from(rollupDay)
    .where(eq(rollupDay.day, day))
    .get();
  return r?.ms ?? null;
}

export interface DayRebuild {
  day: DayKey;
  /** rollup_day rows written. */
  rows: number;
  /** Groups recomputed from their sources. */
  rebuilt: DayGroup[];
  /** Groups whose stored values were carried over (source past its horizon). */
  kept: DayGroup[];
  /** horizon_flags written on every row of the day. */
  horizonFlags: number;
}

/**
 * Rebuilds every rollup_day row of a local day (each camera and '*', each dog_key) in one
 * transaction (a savepoint when `conn` is a transaction). A group whose source horizon is after
 * the day's start keeps its stored values and sets its horizon_flags bit (rule P3). Run it after
 * the day's sources are complete enough (the nightly runner; "today" is rebuilt repeatedly).
 */
export function rebuildDay(conn: Conn, day: DayKey, ctx: StatsContext): DayRebuild {
  const { startMs } = dayBounds(day, ctx.timezone);
  const rebuilt = DAY_GROUPS.filter((g) => startMs >= dayGroupHorizon(g, ctx.horizons));
  const kept = DAY_GROUPS.filter((g) => !rebuilt.includes(g));
  let horizonFlags = 0;
  for (const g of kept) horizonFlags |= DAY_GROUP_FLAG[g];

  return conn.transaction((tx) => {
    const cams = camerasOf(tx, startMs);
    const fresh = compute(tx, day, ctx, new Set(rebuilt), cams);
    const old = kept.length > 0 ? storedDay(tx, day) : new Map<string, DayValues>();
    const keys = new Set([...fresh.keys(), ...old.keys()]);
    // built_ms says "identities as of" to the held-out guard (heldOutStaleDays). Carried activity
    // or bark columns keep the dog keys of the earlier build, so the day keeps that build's time.
    const builtMs = kept.some((g) => IDENTITY_GROUPS.includes(g))
      ? Math.min(ctx.nowMs, storedBuiltMs(tx, day) ?? ctx.nowMs)
      : ctx.nowMs;
    const out: Array<typeof rollupDay.$inferInsert> = [];
    for (const k of [...keys].sort()) {
      const [cameraKey, dogKey] = splitKey(k);
      const v = carryOver(fresh.get(k), old.get(k), kept);
      if (dogKey !== DOG_KEY_HOUSEHOLD && !holdsSomething(v)) continue;
      out.push({
        day,
        cameraKey,
        dogKey,
        ...v,
        distanceBl: Math.max(0, v.distanceBl),
        kinds: json(v.kinds),
        pairs: json(v.pairs),
        zones: json(v.zones),
        hourly: json(v.hourly),
        builtMs,
        horizonFlags,
      });
    }
    tx.delete(rollupDay).where(eq(rollupDay.day, day)).run();
    for (let i = 0; i < out.length; i += INSERT_ROWS) {
      tx.insert(rollupDay)
        .values(out.slice(i, i + INSERT_ROWS))
        .run();
    }
    return { day, rows: out.length, rebuilt: [...rebuilt], kept: [...kept], horizonFlags };
  });
}
