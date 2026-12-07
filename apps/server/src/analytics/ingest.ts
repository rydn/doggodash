// Ingest of the daemon's spooled messages (design-3 s12): every frame is committed in one SQLite
// transaction; each envelope id goes into events_in first (INSERT OR IGNORE) and a replayed
// envelope that is already there is skipped, so the daemon's at-least-once delivery stores
// everything exactly once. Track updates and ends for an unknown track are skipped (events_in
// still records them). Audio messages (audio.state, bark.start, bark.end) are stored by
// audio/ingest.ts in the same transaction, track.embedding by identity/ingest.ts, motion buckets
// (phase 6) by motion.ts; at the end of the frame transaction the identity hook re-identifies the
// touched tracks and derives activity for the ended ones (in a savepoint: a failure there never
// loses the frame). Node then acks the frame's highest seq.
import {
  cameraPoseLog,
  cameraPresets,
  cameras,
  type DbHandle,
  eventsIn,
  trackSamples,
  tracks,
  trackZones,
  zones,
} from "@doggodash/db";
import type { ServerEvent } from "@doggodash/shared";
import type {
  AudioStateChange,
  CameraStateChange,
  DaemonEnvelope,
  Sample,
  TrackEnd,
  TrackStart,
  TrackUpdate,
  ZoneEvent,
} from "@doggodash/shared/daemon";
import { and, desc, eq, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  type AudioIngestContext,
  ingestAudio,
  onDogTrack,
  UNKNOWN_TAGGER,
} from "../audio/ingest.js";
import {
  createPendingIdentity,
  type IdentityIngestHook,
  ingestEmbedding,
} from "../identity/ingest.js";
import type { Logger } from "../log.js";
import type { Clock } from "../scheduler.js";
import { ingestMotion } from "./motion.js";

/** What audio ingest needs per frame: the attribution window and the hello's tagger name. */
export type AudioIngestSettings = Pick<AudioIngestContext, "attributionWindowMs" | "tagger">;

export interface IngestDeps {
  db: DbHandle;
  log: Logger;
  clock: Clock;
  /** Read once per frame (default: a 5 s attribution window, tagger "unknown"). */
  audio?: () => AudioIngestSettings;
  /** Identity (IdentityService): model keys and the per-frame identity / activity work. */
  identity?: IdentityIngestHook;
}

export interface IngestOutcome {
  /** Highest seq of the frame, all of it now stored (or skipped for good); null: no spooled
   * envelope in the frame. */
  upToSeq: number | null;
  /** New envelopes stored. */
  applied: number;
  /** Envelopes already in events_in (replays). */
  duplicates: number;
  /** Envelopes that could not be stored even on their own, skipped for good (logged). */
  failed: number;
  /** track.* and bark.* events, to emit now that they are committed. */
  events: ServerEvent[];
  /** New camera.state bodies in order (committed), for coverage and status. */
  cameraStates: CameraStateChange[];
  /** New audio.state bodies in order (committed), for audio coverage and status. */
  audioStates: AudioStateChange[];
  /** Tracks (database ids) that got new embeddings, ended, or started in the frame. */
  embeddedTracks: number[];
  endedTracks: number[];
  startedTracks: number[];
}

/** The frame could not be stored at all (e.g. the database is gone): do not ack it. */
export class IngestError extends Error {
  override name = "IngestError";
}

export interface Ingest {
  /**
   * Store the spooled envelopes of one frame (live-only ones are ignored) in one transaction.
   * If that fails, each envelope is tried on its own and the ones that still fail are skipped;
   * throws IngestError when none could be stored.
   */
  ingest(envelopes: readonly DaemonEnvelope[], bootId: string): IngestOutcome;
  /**
   * Close the tracks the daemon boot `bootId` cannot own: open tracks of another boot, and open
   * tracks that started before `cutoffMs` (when this boot was spawned; a replayed start of an
   * older boot is stored under the boot whose connection delivered it). end = last seen,
   * reason daemon_restart; a later real track.end still replaces it. Returns track.ended events.
   */
  closeStaleTracks(bootId: string, cutoffMs: number): ServerEvent[];
}

interface Accumulator {
  applied: number;
  duplicates: number;
  events: ServerEvent[];
  cameraStates: CameraStateChange[];
  audioStates: AudioStateChange[];
  embeddedTracks: Set<number>;
  endedTracks: Set<number>;
  startedTracks: Set<number>;
}

/** Without the audio dependency: design-5's default attribution window. */
const DEFAULT_AUDIO_INGEST: AudioIngestSettings = {
  attributionWindowMs: 5000,
  tagger: UNKNOWN_TAGGER,
};

type Tx = Parameters<Parameters<DbHandle["db"]["transaction"]>[0]>[0];

const sampleRow = (trackId: number, s: Sample) => ({
  trackId,
  tsMs: s.tsMs,
  x: s.box[0],
  y: s.box[1],
  w: s.box[2],
  h: s.box[3],
  score: s.score,
  stationary: s.stationary,
  speed: speedOf(s.speed),
});

/** Body lengths per second, NULL when absent (older daemons); the columns have no CHECK. */
function speedOf(v: number | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : null;
}

export function createIngest(deps: IngestDeps): Ingest {
  const { db } = deps.db;
  const log = deps.log;

  function cameraKnown(tx: Tx, cameraId: string): boolean {
    return (
      tx.select({ id: cameras.id }).from(cameras).where(eq(cameras.id, cameraId)).get() !==
      undefined
    );
  }

  function presetOf(tx: Tx, cameraId: string, presetId: number | null): number | null {
    if (presetId === null) return null;
    const row = tx
      .select({ id: cameraPresets.id })
      .from(cameraPresets)
      .where(and(eq(cameraPresets.id, presetId), eq(cameraPresets.cameraId, cameraId)))
      .get();
    return row ? row.id : null;
  }

  /** The camera's latest pose log row at `atMs` (plan rule 4: which view the track is in). */
  function poseLogAt(tx: Tx, cameraId: string, atMs: number): number | null {
    const row = tx
      .select({ id: cameraPoseLog.id })
      .from(cameraPoseLog)
      .where(and(eq(cameraPoseLog.cameraId, cameraId), lte(cameraPoseLog.tsMs, atMs)))
      .orderBy(desc(cameraPoseLog.tsMs), desc(cameraPoseLog.id))
      .limit(1)
      .get();
    return row ? row.id : null;
  }

  function trackByUuid(tx: Tx, uuid: string) {
    return tx
      .select({
        id: tracks.id,
        cameraId: tracks.cameraId,
        class: tracks.class,
        startMs: tracks.startMs,
        endMs: tracks.endMs,
        endReason: tracks.endReason,
        lastSeenMs: tracks.lastSeenMs,
        maxScore: tracks.maxScore,
        sampleCount: tracks.sampleCount,
      })
      .from(tracks)
      .where(eq(tracks.uuid, uuid))
      .get();
  }

  /** True when the track was stored. */
  function startTrack(tx: Tx, body: TrackStart, bootId: string, acc: Accumulator): boolean {
    if (!cameraKnown(tx, body.cameraId)) {
      log.warn({ cameraId: body.cameraId }, "track.start for an unknown camera skipped");
      return false;
    }
    const first = body.first;
    const [x, y, w, h] = first.box;
    const row = tx
      .insert(tracks)
      .values({
        uuid: body.trackId,
        cameraId: body.cameraId,
        class: body.class,
        bootId,
        presetId: presetOf(tx, body.cameraId, body.presetId),
        poseLogId: poseLogAt(tx, body.cameraId, body.startMs),
        startMs: body.startMs,
        lastSeenMs: Math.max(body.startMs, first.tsMs),
        maxScore: first.score,
        sampleCount: 1,
        bestTsMs: first.tsMs,
        bestX: x,
        bestY: y,
        bestW: w,
        bestH: h,
        thumbState: "pending",
        createdMs: deps.clock.now(),
      })
      .onConflictDoNothing()
      .returning({ id: tracks.id })
      .get();
    if (!row) {
      log.debug({ trackId: body.trackId }, "track.start for a stored track skipped");
      return false;
    }
    tx.insert(trackSamples).values(sampleRow(row.id, first)).run();
    createPendingIdentity(tx, row.id, body.class);
    acc.startedTracks.add(row.id);
    acc.events.push({
      type: "track.started",
      cameraId: body.cameraId,
      trackId: row.id,
      class: body.class,
      startMs: body.startMs,
    });
    return true;
  }

  function applyZoneEvent(tx: Tx, trackId: number, event: ZoneEvent): void {
    if (event.kind === "enter") {
      const zone = tx.select({ id: zones.id }).from(zones).where(eq(zones.id, event.zoneId)).get();
      if (!zone) {
        log.warn({ zoneId: event.zoneId }, "zone enter for an unknown zone skipped");
        return;
      }
      tx.insert(trackZones)
        .values({ trackId, zoneId: event.zoneId, enterMs: event.tsMs })
        .onConflictDoNothing()
        .run();
      return;
    }
    const visit = tx
      .select({ enterMs: trackZones.enterMs })
      .from(trackZones)
      .where(
        and(
          eq(trackZones.trackId, trackId),
          eq(trackZones.zoneId, event.zoneId),
          isNull(trackZones.exitMs),
          lte(trackZones.enterMs, event.tsMs),
        ),
      )
      .orderBy(desc(trackZones.enterMs))
      .limit(1)
      .get();
    if (!visit) return;
    tx.update(trackZones)
      .set({ exitMs: event.tsMs })
      .where(
        and(
          eq(trackZones.trackId, trackId),
          eq(trackZones.zoneId, event.zoneId),
          eq(trackZones.enterMs, visit.enterMs),
        ),
      )
      .run();
  }

  /** Zone visits still open when the track ends end with it. */
  function closeVisits(tx: Tx, trackId: number, atMs: number): void {
    tx.update(trackZones)
      .set({ exitMs: sql`max(${trackZones.enterMs}, ${atMs})` })
      .where(and(eq(trackZones.trackId, trackId), isNull(trackZones.exitMs)))
      .run();
  }

  function updateTrack(tx: Tx, body: TrackUpdate, acc: Accumulator): void {
    const track = trackByUuid(tx, body.trackId);
    if (!track) {
      log.debug({ trackId: body.trackId }, "track.update for an unknown track skipped");
      return;
    }
    if (body.samples.length > 0) {
      tx.insert(trackSamples)
        .values(body.samples.map((s) => sampleRow(track.id, s)))
        .run();
      const lastSeenMs = body.samples.reduce((m, s) => Math.max(m, s.tsMs), track.lastSeenMs);
      const maxScore = body.samples.reduce((m, s) => Math.max(m, s.score), track.maxScore);
      tx.update(tracks)
        .set({
          lastSeenMs,
          maxScore,
          sampleCount: track.sampleCount + body.samples.length,
          // Closed by Node on a daemon restart but still reported: keep its end at the last sighting.
          ...(track.endReason === "daemon_restart" ? { endMs: lastSeenMs } : {}),
        })
        .where(eq(tracks.id, track.id))
        .run();
    }
    // A dog/cat track's class follows the vote of its detections.
    if (body.class !== null) {
      tx.update(tracks).set({ class: body.class }).where(eq(tracks.id, track.id)).run();
      if (body.class !== track.class) {
        acc.events.push({
          type: "track.updated",
          cameraId: track.cameraId,
          trackId: track.id,
          class: body.class,
        });
      }
    }
    for (const event of body.zones) applyZoneEvent(tx, track.id, event);
  }

  /** The ended track's start, or null when nothing changed. */
  function endTrack(tx: Tx, body: TrackEnd, acc: Accumulator): number | null {
    const track = trackByUuid(tx, body.trackId);
    if (!track) {
      log.debug({ trackId: body.trackId }, "track.end for an unknown track skipped");
      return null;
    }
    // A real end replaces Node's daemon_restart close-out; any other end is final.
    if (track.endMs !== null && track.endReason !== "daemon_restart") return null;
    const endMs = Math.max(body.endMs, track.startMs);
    const [x, y, w, h] = body.best.box;
    tx.update(tracks)
      .set({
        // The final class: dog and cat tracks are classed by vote and may change after start.
        class: body.class,
        endMs,
        endReason: body.reason,
        lastSeenMs: Math.max(track.lastSeenMs, body.best.tsMs),
        maxScore: Math.max(track.maxScore, body.stats.maxScore),
        medianScore: body.stats.medianScore,
        sampleCount: Math.max(track.sampleCount, body.stats.samples),
        stationaryMs: body.stats.stationaryMs,
        movingMs: body.stats.movingMs,
        bestTsMs: body.best.tsMs,
        bestX: x,
        bestY: y,
        bestW: w,
        bestH: h,
        maxSpeed: speedOf(body.stats.maxSpeed),
      })
      .where(eq(tracks.id, track.id))
      .run();
    closeVisits(tx, track.id, endMs);
    acc.endedTracks.add(track.id);
    if (track.endMs === null) {
      acc.events.push({ type: "track.ended", cameraId: track.cameraId, trackId: track.id });
    }
    return track.startMs;
  }

  function applyOne(
    tx: Tx,
    envelope: DaemonEnvelope,
    audio: AudioIngestContext,
    acc: Accumulator,
  ): void {
    const bootId = audio.bootId;
    const seq = envelope.seq;
    if (seq === null) return;
    const stored = tx
      .insert(eventsIn)
      .values({
        id: envelope.id,
        bootId,
        seq,
        kind: envelope.body.type,
        receivedMs: deps.clock.now(),
      })
      .onConflictDoNothing()
      .run();
    if (stored.changes === 0) {
      acc.duplicates++;
      return;
    }
    acc.applied++;
    const body = envelope.body;
    switch (body.type) {
      case "track.start":
        // A dog seen now may claim recent barks that had no visible dog.
        if (startTrack(tx, body, bootId, acc)) onDogTrack(tx, body, audio, acc);
        break;
      case "track.update":
        updateTrack(tx, body, acc);
        break;
      case "track.end": {
        const startMs = endTrack(tx, body, acc);
        if (startMs !== null) onDogTrack(tx, { class: body.class, startMs }, audio, acc);
        break;
      }
      case "track.embedding": {
        const trackId = ingestEmbedding(tx, body, {
          nowMs: audio.nowMs,
          log,
          modelKey: (name) => deps.identity?.modelKey(name) ?? name,
        });
        if (trackId !== null) acc.embeddedTracks.add(trackId);
        break;
      }
      case "camera.state": {
        const { type: _type, ...change } = body;
        acc.cameraStates.push(change);
        break;
      }
      case "motion":
        // Phase 6: motion buckets for retention (analytics/motion.ts).
        ingestMotion(tx, body);
        break;
      default:
        // audio.state, bark.start and bark.end; hello, health and paused are never spooled.
        ingestAudio(tx, body, audio, acc);
        break;
    }
  }

  const fresh = (): Accumulator => ({
    applied: 0,
    duplicates: 0,
    events: [],
    cameraStates: [],
    audioStates: [],
    embeddedTracks: new Set(),
    endedTracks: new Set(),
    startedTracks: new Set(),
  });

  const frameOf = (
    acc: Accumulator,
  ): Pick<IngestOutcome, "embeddedTracks" | "endedTracks" | "startedTracks"> => ({
    embeddedTracks: [...acc.embeddedTracks],
    endedTracks: [...acc.endedTracks],
    startedTracks: [...acc.startedTracks],
  });

  /** Identity / activity for the touched tracks, in a savepoint of the frame transaction. */
  function identityWork(tx: Tx, acc: Accumulator): void {
    const hook = deps.identity;
    if (!hook) return;
    if (acc.embeddedTracks.size === 0 && acc.endedTracks.size === 0) return;
    try {
      const events = tx.transaction((sp) => hook.inFrame(sp, frameOf(acc)));
      acc.events.push(...events);
    } catch (err) {
      log.error({ err }, "identity work of the frame failed; the frame is stored without it");
    }
  }

  return {
    ingest(envelopes, bootId) {
      const spooled = envelopes.filter((e) => e.seq !== null);
      if (spooled.length === 0) {
        return {
          upToSeq: null,
          applied: 0,
          duplicates: 0,
          failed: 0,
          events: [],
          cameraStates: [],
          audioStates: [],
          embeddedTracks: [],
          endedTracks: [],
          startedTracks: [],
        };
      }
      const upToSeq = spooled.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
      const audio: AudioIngestContext = {
        ...(deps.audio?.() ?? DEFAULT_AUDIO_INGEST),
        bootId,
        nowMs: deps.clock.now(),
        log,
      };
      let acc = fresh();
      let failed = 0;
      try {
        db.transaction((tx) => {
          for (const envelope of spooled) applyOne(tx, envelope, audio, acc);
          identityWork(tx, acc);
        });
      } catch (frameErr) {
        log.warn(
          { err: frameErr, envelopes: spooled.length },
          "frame ingest failed; retrying one by one",
        );
        acc = fresh();
        for (const envelope of spooled) {
          const one = fresh();
          try {
            db.transaction((tx) => {
              applyOne(tx, envelope, audio, one);
              identityWork(tx, one);
            });
          } catch (err) {
            failed++;
            log.error(
              { err, id: envelope.id, seq: envelope.seq, kind: envelope.body.type },
              "daemon message could not be stored; skipped",
            );
            continue;
          }
          acc.applied += one.applied;
          acc.duplicates += one.duplicates;
          acc.events.push(...one.events);
          acc.cameraStates.push(...one.cameraStates);
          acc.audioStates.push(...one.audioStates);
          for (const id of one.embeddedTracks) acc.embeddedTracks.add(id);
          for (const id of one.endedTracks) acc.endedTracks.add(id);
          for (const id of one.startedTracks) acc.startedTracks.add(id);
        }
        if (failed === spooled.length) {
          throw new IngestError("no message of the frame could be stored", { cause: frameErr });
        }
      }
      return {
        upToSeq,
        failed,
        applied: acc.applied,
        duplicates: acc.duplicates,
        events: acc.events,
        cameraStates: acc.cameraStates,
        audioStates: acc.audioStates,
        ...frameOf(acc),
      };
    },

    closeStaleTracks(bootId, cutoffMs) {
      const events: ServerEvent[] = [];
      db.transaction((tx) => {
        const stale = tx
          .select({ id: tracks.id, cameraId: tracks.cameraId, lastSeenMs: tracks.lastSeenMs })
          .from(tracks)
          .where(
            and(isNull(tracks.endMs), or(ne(tracks.bootId, bootId), lt(tracks.startMs, cutoffMs))),
          )
          .all();
        for (const track of stale) {
          tx.update(tracks)
            .set({ endMs: track.lastSeenMs, endReason: "daemon_restart" })
            .where(eq(tracks.id, track.id))
            .run();
          closeVisits(tx, track.id, track.lastSeenMs);
          events.push({ type: "track.ended", cameraId: track.cameraId, trackId: track.id });
        }
        const acc = fresh();
        for (const track of stale) acc.endedTracks.add(track.id);
        identityWork(tx, acc);
        events.push(...acc.events);
      });
      if (events.length > 0) {
        log.info({ tracks: events.length }, "closed tracks left open by a previous daemon run");
      }
      return events;
    },
  };
}
