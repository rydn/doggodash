// Identity service (design-4/5): owns the in-memory gallery, re-identifies tracks as their
// embeddings arrive (inside the ingest frame transaction), after corrections and after gallery
// rebuilds (background job), and derives activity for ended tracks. Routes (T11) and the
// analytics service (T10) talk to it through IdentityService.
import type { DbHandle } from "@doggodash/db";
import { trackEmbeddings, trackIdentities, tracks } from "@doggodash/db";
import type {
  CropPrediction,
  Gallery as GalleryView,
  ServerDataPaths,
  ServerEvent,
} from "@doggodash/shared";
import type { EmbedModelInfo } from "@doggodash/shared/daemon";
import { and, desc, eq, exists, inArray, isNull, ne, or } from "drizzle-orm";
import {
  type Conn,
  DOG_GROUP,
  deriveEndedTrack,
  derivePostureUpdate,
  endedDogTracks,
  loadTrack,
} from "../activity/derive.js";
import type { Logger } from "../log.js";
import type { Clock } from "../scheduler.js";
import { type GalleryState, loadGallery } from "./gallery.js";
import {
  type Correction,
  checkCorrection,
  computeAuto,
  cropPrediction,
  type Effective,
  type IdentityChange,
  identityEvent,
  propagateChange,
  trackEmbeddingsOf,
  writeIdentity,
} from "./identities.js";
import type { FrameTracks, IdentityIngestHook } from "./ingest.js";
import { type Lighting, matchEmbedding, matchTrack, type TrackVerdict } from "./matcher.js";
import {
  bumpGalleryRev,
  deriveKey,
  deriveSettings,
  type IdentitySettingsSource,
  identitySettings,
  matcherKey,
  matcherSettings,
  modelKey,
  readGalleryRev,
} from "./settings.js";

export { type Correction, type Effective, IdentityError } from "./identities.js";
export type { FrameTracks, IdentityIngestHook } from "./ingest.js";

export interface IdentityDeps {
  db: DbHandle;
  log: Logger;
  clock: Clock;
  events: { emit(event: ServerEvent): void };
  settings: IdentitySettingsSource;
  paths: Pick<ServerDataPaths, "cropsDir">;
}

/** Test seams. */
export interface IdentityOptions {
  /** Gallery rebuilds coalesce for this long (default 2000; 0 = rebuild synchronously). */
  rebuildDebounceMs?: number;
  /** Tracks per background tick (default 500). */
  chunk?: number;
  /** Schedules the next background tick (default setImmediate). */
  defer?: (fn: () => void) => void;
}

export interface IdentityStatus {
  enabled: boolean;
  /** Model key of the daemon's embedder; null before a hello or without an embedder. */
  model: string | null;
  galleryModel: string | null;
  galleryRev: number;
  decisive: { day: boolean; ir: boolean };
  /** A rebuild is waiting for its debounce. */
  rebuildPending: boolean;
  reidentifying: boolean;
  rederiving: boolean;
}

export interface LiveTrackMatch {
  trackId: number;
  status: TrackVerdict["status"];
  dogId: number | null;
  confidence: number;
  votes: TrackVerdict["votes"];
  galleryRev: number;
  embeddings: { embeddingId: number; tsMs: number; prediction: CropPrediction | null }[];
}

export interface IdentityService extends IdentityIngestHook {
  start(): void;
  stop(): void;
  status(): IdentityStatus;
  /** The daemon's hello embedModel (null: no embedder). A new model rebuilds the gallery. */
  setModel(info: EmbedModelInfo | null): void;
  /** The daemon's hello poseModel (phase 6): stored pose model keys carry its sha. */
  setPoseModel(info: Pick<EmbedModelInfo, "name" | "sha256"> | null): void;
  /** After the ingest frame committed: retries tracks whose in-frame work failed. */
  afterCommit(frame: FrameTracks): void;
  gallery(): GalleryView;
  /** Schedule a gallery rebuild (debounced) after a label, span, dog or correction change. */
  rebuild(reason: string): void;
  /** Re-identify one track now (own transaction); returns its effective identity. */
  recomputeTrack(trackId: number): Effective | null;
  /** Throws IdentityError (not_found, not_dog_group, unknown_dog, archived_dog, bad_request). */
  setCorrection(trackId: number, correction: Correction): Effective;
  clearCorrection(trackId: number): Effective;
  /** The track matched now, optionally leaving its own gallery vectors out. Null: no track. */
  matchTrackLive(trackId: number, opts?: { leaveOneOut?: boolean }): LiveTrackMatch | null;
  /** One crop's prediction with the current gallery (null: other model or not decisive). */
  predict(e: { vector: Float32Array; lighting: Lighting; model: string }): CropPrediction | null;
  /** The current gallery (evaluation, tuning). */
  snapshot(): GalleryState;
  /** Re-derive activity of ended dog-group tracks overlapping [from, to] in the background. */
  rederive(range: { from: number; to: number }): void;
}

const DAY_MS = 86_400_000;

export function createIdentity(deps: IdentityDeps, options: IdentityOptions = {}): IdentityService {
  const { db } = deps.db;
  const log = deps.log.child({ component: "identity" });
  const debounceMs = options.rebuildDebounceMs ?? 2000;
  const chunk = options.chunk ?? 500;
  const defer = options.defer ?? ((fn: () => void) => void setImmediate(fn));

  let model: EmbedModelInfo | null = null;
  let poseModel: Pick<EmbedModelInfo, "name" | "sha256"> | null = null;
  /** The model key the gallery uses: the daemon's, else the last one known. */
  let galleryModelKey: string | null = null;
  let state: GalleryState | null = null;
  let rebuildTimer: NodeJS.Timeout | null = null;
  let running = false;
  let unsubscribe: (() => void) | null = null;
  let lastMatcherKey = "";
  let lastDeriveKey = "";
  /** Tracks whose in-frame identity / activity work failed, retried after the commit. */
  const retry = new Set<number>();
  /** Background jobs: bumping the generation cancels the running one. */
  let reidentifyGen = 0;
  let reidentifying = false;
  const rederiveQueue: { from: number; to: number; afterId: number }[] = [];
  let rederiving = false;

  const settings = () => identitySettings(deps.settings);

  /**
   * Tracks that started before this have lost samples to the sample prune (tracks are kept much
   * longer), so a re-derive leaves them as they are.
   */
  function sampleCutoffMs(): number {
    const days = deps.settings.get().analytics.sampleRetentionDays;
    return Number.isFinite(days) ? deps.clock.now() - days * DAY_MS : Number.NEGATIVE_INFINITY;
  }

  function buildState(rev: number): GalleryState {
    const s = settings();
    return loadGallery(db, {
      rev,
      model: galleryModelKey,
      fromCorrections: s.galleryFromCorrections,
      settings: matcherSettings(s),
      nowMs: deps.clock.now(),
    });
  }

  function current(): GalleryState {
    if (!state) {
      state = buildState(readGalleryRev(db));
      if (galleryModelKey === null) galleryModelKey = state.model;
    }
    return state;
  }

  function rebuildNow(reason: string): void {
    if (rebuildTimer) {
      clearTimeout(rebuildTimer);
      rebuildTimer = null;
    }
    const rev = bumpGalleryRev(db, deps.clock.now());
    state = buildState(rev);
    if (galleryModelKey === null) galleryModelKey = state.model;
    log.info(
      { reason, rev, decisive: state.view.decisive, vectors: state.members.size },
      "identity gallery rebuilt",
    );
    deps.events.emit({ type: "identity.gallery", rev });
    startReidentify();
  }

  /**
   * Re-identify, newest first, every track with embeddings computed with an older gallery. Any
   * running job is cancelled first, also when identity is disabled: with identity off no track
   * gets the new gallery_rev, so a job left running would select the same rows forever.
   */
  function startReidentify(): void {
    const gen = ++reidentifyGen;
    reidentifying = false;
    if (!running || !settings().enabled) return;
    reidentifying = true;
    const failed = new Set<number>();
    const tick = () => {
      if (gen !== reidentifyGen) return;
      if (!running || !settings().enabled) {
        reidentifying = false;
        return;
      }
      const g = current();
      const rows = db
        .select({ id: tracks.id })
        .from(tracks)
        .innerJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
        .where(
          and(
            inArray(tracks.class, [...DOG_GROUP]),
            or(isNull(trackIdentities.galleryRev), ne(trackIdentities.galleryRev, g.rev)),
            exists(
              db
                .select({ one: trackEmbeddings.id })
                .from(trackEmbeddings)
                .where(eq(trackEmbeddings.trackId, tracks.id)),
            ),
          ),
        )
        .orderBy(desc(tracks.startMs), desc(tracks.id))
        .limit(chunk + failed.size)
        .all()
        .map((r) => r.id)
        .filter((id) => !failed.has(id))
        .slice(0, chunk);
      if (rows.length === 0) {
        reidentifying = false;
        return;
      }
      const events: ServerEvent[] = [];
      for (const id of rows) {
        try {
          db.transaction((tx) => {
            const local: ServerEvent[] = [];
            processTrack(tx, id, { ended: false, embedded: false }, local);
            events.push(...local);
          });
        } catch (err) {
          failed.add(id);
          log.warn({ err, trackId: id }, "could not re-identify a track");
        }
      }
      for (const e of events) deps.events.emit(e);
      defer(tick);
    };
    defer(tick);
  }

  function startRederive(): void {
    if (rederiving || !running) return;
    rederiving = true;
    const tick = () => {
      if (!running) {
        rederiving = false;
        return;
      }
      const job = rederiveQueue[0];
      if (!job) {
        rederiving = false;
        return;
      }
      const ids = endedDogTracks(db, job, job.afterId, chunk, sampleCutoffMs());
      if (ids.length === 0) {
        rederiveQueue.shift();
        defer(tick);
        return;
      }
      const ds = deriveSettings(settings());
      for (const id of ids) {
        try {
          db.transaction((tx) => deriveEndedTrack(tx, id, ds));
        } catch (err) {
          log.warn({ err, trackId: id }, "could not re-derive a track's activity");
        }
      }
      job.afterId = ids[ids.length - 1] as number;
      defer(tick);
    };
    defer(tick);
  }

  /**
   * Re-identifies one track and derives what its state calls for: everything when it ended in
   * this frame, the segments when an embedding arrived after its end, and the derived rows'
   * dog when its identity changed.
   */
  function processTrack(
    conn: Conn,
    trackId: number,
    why: { ended: boolean; embedded: boolean },
    events: ServerEvent[],
  ): void {
    const track = loadTrack(conn, trackId);
    if (!track || !(DOG_GROUP as readonly string[]).includes(track.class)) return;
    const s = settings();
    const ds = deriveSettings(s);
    let change: IdentityChange | null = null;
    if (s.enabled) {
      const g = current();
      change = writeIdentity(conn, trackId, {
        auto: {
          result: computeAuto(conn, trackId, track.endMs === null, g, matcherSettings(s)),
          galleryRev: g.rev,
          nowMs: deps.clock.now(),
        },
      });
    }
    if (track.endMs === null) {
      if (change?.changed) propagateChange(conn, change, ds, events);
      return;
    }
    if (why.ended) {
      // A full derive with the new dog; the old dog's visits are rebuilt too.
      if (change?.changed) events.push(identityEvent(change));
      const oldDog =
        change?.changed && change.before.status === "dog" ? change.before.dogId : undefined;
      if (deriveEndedTrack(conn, trackId, ds, oldDog)) {
        events.push({ type: "activity.updated", trackId });
      }
      return;
    }
    let moved = change ? propagateChange(conn, change, ds, events) : false;
    if (why.embedded) moved = derivePostureUpdate(conn, trackId, ds) || moved;
    if (moved) events.push({ type: "activity.updated", trackId });
  }

  function runFrame(conn: Conn, frame: FrameTracks): ServerEvent[] {
    const ended = new Set(frame.endedTracks);
    const embedded = new Set(frame.embeddedTracks);
    const events: ServerEvent[] = [];
    for (const id of new Set([...frame.embeddedTracks, ...frame.endedTracks])) {
      try {
        conn.transaction((sp) => {
          const local: ServerEvent[] = [];
          processTrack(sp, id, { ended: ended.has(id), embedded: embedded.has(id) }, local);
          events.push(...local);
        });
      } catch (err) {
        retry.add(id);
        log.warn({ err, trackId: id }, "identity work failed in the ingest frame; retrying later");
      }
    }
    return events;
  }

  function readEffective(trackId: number): Effective | null {
    const row = db
      .select({ status: trackIdentities.effectiveStatus, dogId: trackIdentities.effectiveDogId })
      .from(trackIdentities)
      .where(eq(trackIdentities.trackId, trackId))
      .get();
    return row ? { status: row.status, dogId: row.dogId } : null;
  }

  function correct(trackId: number, value: Correction | null): Effective {
    const events: ServerEvent[] = [];
    const change = db.transaction((tx) => {
      const checked = value === null ? null : checkCorrection(tx, value);
      const c = writeIdentity(tx, trackId, {
        correction: { value: checked, nowMs: deps.clock.now() },
      });
      if (propagateChange(tx, c, deriveSettings(settings()), events)) {
        events.push({ type: "activity.updated", trackId });
      }
      return c;
    });
    for (const e of events) deps.events.emit(e);
    if (settings().galleryFromCorrections) service.rebuild("correction");
    return change.after;
  }

  const service: IdentityService = {
    start() {
      if (running) return;
      running = true;
      const s = settings();
      lastMatcherKey = matcherKey(s);
      lastDeriveKey = deriveKey(s);
      current();
      unsubscribe =
        deps.settings.onChange?.(() => {
          const next = settings();
          const mk = matcherKey(next);
          const dk = deriveKey(next);
          if (mk !== lastMatcherKey) {
            lastMatcherKey = mk;
            service.rebuild("settings");
          }
          if (dk !== lastDeriveKey) {
            lastDeriveKey = dk;
            service.rederive({ from: 0, to: deps.clock.now() });
          }
        }) ?? null;
      startReidentify();
    },

    stop() {
      running = false;
      reidentifyGen++;
      reidentifying = false;
      rederiving = false;
      if (rebuildTimer) clearTimeout(rebuildTimer);
      rebuildTimer = null;
      unsubscribe?.();
      unsubscribe = null;
    },

    status() {
      const g = current();
      return {
        enabled: settings().enabled,
        model: model ? modelKey(model) : null,
        galleryModel: g.model,
        galleryRev: g.rev,
        decisive: { ...g.view.decisive },
        rebuildPending: rebuildTimer !== null,
        reidentifying,
        rederiving,
      };
    },

    setModel(info) {
      model = info;
      if (!info) return;
      const key = modelKey(info);
      if (key === galleryModelKey && state) return;
      const changed = galleryModelKey !== null && galleryModelKey !== key;
      galleryModelKey = key;
      if (changed) log.info({ model: key }, "embedder model changed; rebuilding the gallery");
      service.rebuild("model");
    },

    setPoseModel(info) {
      poseModel = info;
    },

    modelKey(name) {
      if (model && model.name === name) return modelKey(model);
      return poseModel && poseModel.name === name ? modelKey(poseModel) : name;
    },

    inFrame(conn, frame) {
      return runFrame(conn, frame);
    },

    afterCommit(_frame) {
      if (retry.size === 0) return;
      const ids = [...retry];
      retry.clear();
      for (const id of ids) {
        const events: ServerEvent[] = [];
        try {
          db.transaction((tx) => {
            // Ended tracks are fully re-derived (ended: true covers a late embedding too).
            const ended = (loadTrack(tx, id)?.endMs ?? null) !== null;
            processTrack(tx, id, { ended, embedded: true }, events);
          });
        } catch (err) {
          log.error({ err, trackId: id }, "identity work for a track failed again; skipped");
          continue;
        }
        for (const e of events) deps.events.emit(e);
      }
    },

    gallery() {
      return current().view;
    },

    rebuild(reason) {
      if (debounceMs <= 0) {
        rebuildNow(reason);
        return;
      }
      if (rebuildTimer) clearTimeout(rebuildTimer);
      rebuildTimer = setTimeout(() => {
        rebuildTimer = null;
        try {
          rebuildNow(reason);
        } catch (err) {
          log.error({ err }, "identity gallery rebuild failed");
        }
      }, debounceMs);
      rebuildTimer.unref?.();
    },

    recomputeTrack(trackId) {
      const events: ServerEvent[] = [];
      db.transaction((tx) => processTrack(tx, trackId, { ended: false, embedded: false }, events));
      for (const e of events) deps.events.emit(e);
      return readEffective(trackId);
    },

    setCorrection(trackId, correction) {
      return correct(trackId, correction);
    },

    clearCorrection(trackId) {
      return correct(trackId, null);
    },

    matchTrackLive(trackId, opts = {}) {
      const track = loadTrack(db, trackId);
      if (!track) return null;
      const g = current();
      const embeddings = trackEmbeddingsOf(db, trackId, g.model);
      const result = matchTrack(
        embeddings.map((e) => ({
          vector: e.vector,
          lighting: e.lighting,
          inGallery: g.members.get(e.id),
        })),
        g.gallery,
        g.activeDogIds,
        {
          settings: matcherSettings(settings()),
          leaveOneOut: opts.leaveOneOut ?? false,
          open: track.endMs === null,
        },
      );
      return {
        trackId,
        status: result.status,
        dogId: result.dogId,
        confidence: result.confidence,
        votes: result.votes,
        galleryRev: g.rev,
        embeddings: embeddings.map((e, i) => ({
          embeddingId: e.id,
          tsMs: e.tsMs,
          prediction: result.matches[i] ? cropPrediction(result.matches[i]) : null,
        })),
      };
    },

    predict(e) {
      const g = current();
      if (g.model === null || e.model !== g.model) return null;
      return cropPrediction(matchEmbedding(g.prepared, e));
    },

    snapshot() {
      return current();
    },

    rederive(range) {
      rederiveQueue.push({ from: range.from, to: range.to, afterId: 0 });
      startRederive();
    },
  };
  void deps.paths;
  return service;
}
