// Ingest of the daemon's audio messages (design-5), called from analytics/ingest.ts's message
// switch inside the frame's transaction, after the events_in idempotency check:
// - audio.state goes to the caller for audio coverage;
// - bark.start inserts the open episode (attribution pending);
// - bark.end closes it, or inserts it whole when its start is missing (a replay after a crash),
//   then resolves continuation_of, attributes it and marks cross-camera duplicates.
// The SSE events go out after the commit (the caller emits them). Open episodes the connected
// daemon boot cannot own are closed by closeStaleEpisodes with end_reason daemon_restart; a
// later real bark.end still replaces that.
import { barkEpisodes, cameras, type DbHandle } from "@doggodash/db";
import type { ServerEvent } from "@doggodash/shared";
import type { AudioStateChange, BarkEnd, BarkStart, DaemonMessage } from "@doggodash/shared/daemon";
import { and, eq, isNull, lt, ne, or } from "drizzle-orm";
import type { Logger } from "../log.js";
import { attributeEpisode, markDuplicates, reattributeForTrack } from "./attribution.js";
import { lastListeningEnd } from "./coverage.js";

type Tx = Parameters<Parameters<DbHandle["db"]["transaction"]>[0]>[0];

export interface AudioIngestContext {
  /** The daemon boot whose connection delivered the message. */
  bootId: string;
  nowMs: number;
  /** analytics.audio.attributionWindowS in ms. */
  attributionWindowMs: number;
  /**
   * The tagger of episodes stored from bark.start (bark.end carries its own): the name of the
   * hello's audio model ("unknown" without one).
   */
  tagger: string;
  log: Logger;
}

/** What the caller emits or applies once the transaction committed. */
export interface AudioAccumulator {
  events: ServerEvent[];
  audioStates: AudioStateChange[];
}

/** The fallback tagger name when the hello carries no audio model. */
export const UNKNOWN_TAGGER = "unknown";

function cameraKnown(tx: Tx, cameraId: string): boolean {
  return (
    tx.select({ id: cameras.id }).from(cameras).where(eq(cameras.id, cameraId)).get() !== undefined
  );
}

function episodeByUuid(tx: Tx, uuid: string) {
  return tx
    .select({
      id: barkEpisodes.id,
      cameraId: barkEpisodes.cameraId,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      endReason: barkEpisodes.endReason,
    })
    .from(barkEpisodes)
    .where(eq(barkEpisodes.uuid, uuid))
    .get();
}

function idOf(tx: Tx, uuid: string | null): number | null {
  if (uuid === null) return null;
  return (
    tx.select({ id: barkEpisodes.id }).from(barkEpisodes).where(eq(barkEpisodes.uuid, uuid)).get()
      ?.id ?? null
  );
}

function startEpisode(tx: Tx, body: BarkStart, ctx: AudioIngestContext, acc: AudioAccumulator) {
  if (!cameraKnown(tx, body.cameraId)) {
    ctx.log.warn({ cameraId: body.cameraId }, "bark.start for an unknown camera skipped");
    return;
  }
  const row = tx
    .insert(barkEpisodes)
    .values({
      uuid: body.episodeId,
      cameraId: body.cameraId,
      bootId: ctx.bootId,
      startMs: body.startMs,
      kind: body.kind,
      tagger: ctx.tagger,
      continuationOfId: idOf(tx, body.continuationOf),
      createdMs: ctx.nowMs,
    })
    .onConflictDoNothing()
    .returning({ id: barkEpisodes.id })
    .get();
  if (!row) {
    ctx.log.debug({ episodeId: body.episodeId }, "bark.start for a stored episode skipped");
    return;
  }
  acc.events.push({
    type: "bark.started",
    cameraId: body.cameraId,
    episodeId: row.id,
    kind: body.kind,
    startMs: body.startMs,
  });
}

/** The columns bark.end fills (also for a whole insert). */
function endValues(tx: Tx, body: BarkEnd, startMs: number) {
  return {
    endMs: Math.max(body.endMs, startMs),
    kind: body.kind,
    endReason: body.endReason,
    barkCount: body.barkCount,
    windows: body.windows,
    positiveWindows: body.positiveWindows,
    peakScore: body.peakScore,
    peakMs: body.peakMs,
    meanScore: body.meanScore,
    confidence: body.confidence,
    peaks: JSON.stringify(body.peaks),
    peakDbfs: body.peakDbfs,
    clipStartMs: body.clipStartMs,
    clipEndMs: Math.max(body.clipEndMs, body.clipStartMs),
    scores: JSON.stringify(body.scores),
    tagger: body.tagger,
    headVersion: body.headVersion,
    continuationOfId: idOf(tx, body.continuationOf),
  };
}

function endEpisode(tx: Tx, body: BarkEnd, ctx: AudioIngestContext, acc: AudioAccumulator) {
  const stored = episodeByUuid(tx, body.episodeId);
  let id: number;
  let cameraId: string;
  let startMs: number;
  let endMs: number;
  if (stored) {
    // A real end replaces Node's daemon_restart close-out; any other end is final.
    if (stored.endMs !== null && stored.endReason !== "daemon_restart") return;
    const values = endValues(tx, body, stored.startMs);
    tx.update(barkEpisodes).set(values).where(eq(barkEpisodes.id, stored.id)).run();
    if (stored.endMs !== null) {
      // The close-out had no peak score, so its duplicate links were drawn with 0. Undo them;
      // markDuplicates below redraws them with the real peak.
      const linked = tx
        .select({ id: barkEpisodes.id })
        .from(barkEpisodes)
        .where(eq(barkEpisodes.duplicateOfId, stored.id))
        .all();
      tx.update(barkEpisodes)
        .set({ duplicateOfId: null })
        .where(or(eq(barkEpisodes.id, stored.id), eq(barkEpisodes.duplicateOfId, stored.id)))
        .run();
      for (const row of linked) acc.events.push({ type: "bark.updated", episodeId: row.id });
    }
    ({ id, cameraId, startMs } = stored);
    endMs = values.endMs;
    acc.events.push(
      stored.endMs === null
        ? { type: "bark.ended", cameraId, episodeId: id }
        : { type: "bark.updated", episodeId: id },
    );
  } else {
    // The start was never stored (e.g. lost with the database): store the episode whole.
    if (!cameraKnown(tx, body.cameraId)) {
      ctx.log.warn({ cameraId: body.cameraId }, "bark.end for an unknown camera skipped");
      return;
    }
    const values = endValues(tx, body, body.startMs);
    const row = tx
      .insert(barkEpisodes)
      .values({
        uuid: body.episodeId,
        cameraId: body.cameraId,
        bootId: ctx.bootId,
        startMs: body.startMs,
        createdMs: ctx.nowMs,
        ...values,
      })
      .returning({ id: barkEpisodes.id })
      .get();
    id = row.id;
    cameraId = body.cameraId;
    startMs = body.startMs;
    endMs = values.endMs;
    acc.events.push({ type: "bark.ended", cameraId, episodeId: id });
  }
  attributeEpisode(tx, { id, cameraId, startMs, endMs }, ctx.attributionWindowMs);
  acc.events.push(...markDuplicates(tx, id));
}

/**
 * Store one audio message of a frame (the caller already recorded its envelope in events_in).
 * Returns false for messages that are not audio ones.
 */
export function ingestAudio(
  tx: Tx,
  body: DaemonMessage,
  ctx: AudioIngestContext,
  acc: AudioAccumulator,
): boolean {
  switch (body.type) {
    case "audio.state": {
      const { type: _type, ...change } = body;
      acc.audioStates.push(change);
      return true;
    }
    case "bark.start":
      startEpisode(tx, body, ctx, acc);
      return true;
    case "bark.end":
      endEpisode(tx, body, ctx, acc);
      return true;
    default:
      return false;
  }
}

/**
 * A dog track was stored or ended (track.start, track.end): re-attribute recent episodes that
 * are not visible yet. No-op for other classes.
 */
export function onDogTrack(
  tx: Tx,
  track: { class: string; startMs: number },
  ctx: Pick<AudioIngestContext, "attributionWindowMs">,
  acc: Pick<AudioAccumulator, "events">,
): void {
  if (track.class !== "dog") return;
  acc.events.push(...reattributeForTrack(tx, track, ctx.attributionWindowMs));
}

/**
 * Close the open episodes the daemon boot `bootId` cannot own: open episodes of another boot,
 * and open ones that started before `cutoffMs` (when this boot was spawned; a replayed start of
 * an older boot is stored under the boot whose connection delivered it). end_ms and end_reason
 * are set together: end = the camera's last listening coverage that started before `boundMs`
 * (the old boot cannot have heard longer), at least the start. Each is attributed. Returns
 * bark.ended (and bark.updated) events to emit.
 */
export function closeStaleEpisodes(
  handle: DbHandle,
  bootId: string,
  cutoffMs: number,
  boundMs: number,
  attributionWindowMs: number,
): ServerEvent[] {
  const events: ServerEvent[] = [];
  handle.db.transaction((tx) => {
    const stale = tx
      .select({
        id: barkEpisodes.id,
        cameraId: barkEpisodes.cameraId,
        startMs: barkEpisodes.startMs,
      })
      .from(barkEpisodes)
      .where(
        and(
          isNull(barkEpisodes.endMs),
          or(ne(barkEpisodes.bootId, bootId), lt(barkEpisodes.startMs, cutoffMs)),
        ),
      )
      .all();
    for (const ep of stale) {
      const heard = lastListeningEnd(tx, ep.cameraId, boundMs);
      const endMs = Math.max(ep.startMs, heard ?? ep.startMs);
      tx.update(barkEpisodes)
        .set({ endMs, endReason: "daemon_restart" })
        .where(eq(barkEpisodes.id, ep.id))
        .run();
      attributeEpisode(tx, { ...ep, endMs }, attributionWindowMs);
      events.push({ type: "bark.ended", cameraId: ep.cameraId, episodeId: ep.id });
      events.push(...markDuplicates(tx, ep.id));
    }
  });
  return events;
}
