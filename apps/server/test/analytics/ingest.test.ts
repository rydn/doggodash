import { randomUUID } from "node:crypto";
import {
  cameraPoseLog,
  cameraPresets,
  type DbHandle,
  eventsIn,
  trackSamples,
  tracks,
  trackZones,
  zones,
} from "@doggodash/db";
import type { DaemonEnvelope, DaemonMessage } from "@doggodash/shared/daemon";
import { isSpooled } from "@doggodash/shared/daemon";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIngest, type Ingest, IngestError } from "../../src/analytics/ingest.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";
import { cameraState, health, sample, trackEnd, trackStart, trackUpdate } from "./fake-daemon.js";

const T0 = 1_764_000_000_000;
const BOOT_A = "0193aaaa-0000-7000-8000-000000000001";
const BOOT_B = "0193bbbb-0000-7000-8000-000000000002";

let seq = 0;
function envelopes(...bodies: DaemonMessage[]): DaemonEnvelope[] {
  return bodies.map((body) => ({
    seq: isSpooled(body) ? ++seq : null,
    id: randomUUID(),
    tsMs: T0,
    body,
  }));
}

function trackRow(db: DbHandle, uuid: string) {
  return db.db.select().from(tracks).where(eq(tracks.uuid, uuid)).get();
}

describe("ingest", () => {
  let db: DbHandle;
  let ingest: Ingest;
  let now: number;

  beforeEach(() => {
    db = memoryDb();
    reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, T0);
    now = T0 + 100_000;
    ingest = createIngest({ db, log: silentLogger(), clock: { now: () => now } });
  });
  afterEach(() => db.sqlite.close());

  it("stores a track from start to end with samples, preset and pose log", () => {
    const preset = db.db
      .insert(cameraPresets)
      .values({ cameraId: "fake-1", onvifToken: "1", name: "door", createdMs: T0, updatedMs: T0 })
      .returning({ id: cameraPresets.id })
      .get();
    const pose = db.db
      .insert(cameraPoseLog)
      .values({
        cameraId: "fake-1",
        tsMs: T0 - 5000,
        event: "move_end",
        presetId: preset.id,
        source: "user",
      })
      .returning({ id: cameraPoseLog.id })
      .get();
    // A later pose row must not be picked for a track that started before it.
    db.db
      .insert(cameraPoseLog)
      .values({ cameraId: "fake-1", tsMs: T0 + 50_000, event: "move_start", source: "user" })
      .run();
    const id = randomUUID();
    const first = ingest.ingest(
      envelopes(trackStart(id, "fake-1", T0, { presetId: preset.id })),
      BOOT_A,
    );
    expect(first.applied).toBe(1);
    const stored = trackRow(db, id);
    expect(stored).toMatchObject({
      cameraId: "fake-1",
      class: "dog",
      bootId: BOOT_A,
      presetId: preset.id,
      poseLogId: pose.id,
      startMs: T0,
      endMs: null,
      lastSeenMs: T0,
      maxScore: 0.875,
      sampleCount: 1,
      thumbState: "pending",
      createdMs: now,
    });
    expect(first.events).toEqual([
      { type: "track.started", cameraId: "fake-1", trackId: stored?.id, class: "dog", startMs: T0 },
    ]);

    const update = ingest.ingest(
      envelopes(
        trackUpdate(id, [sample(T0 + 1000, { score: 0.9 }), sample(T0 + 2000, { score: 0.5 })]),
      ),
      BOOT_A,
    );
    expect(update.events).toEqual([]);
    expect(trackRow(db, id)).toMatchObject({
      lastSeenMs: T0 + 2000,
      maxScore: 0.9,
      sampleCount: 3,
    });

    const end = ingest.ingest(envelopes(trackEnd(id, T0 + 10_000)), BOOT_A);
    expect(end.events).toEqual([{ type: "track.ended", cameraId: "fake-1", trackId: stored?.id }]);
    expect(trackRow(db, id)).toMatchObject({
      endMs: T0 + 10_000,
      endReason: "lost",
      maxScore: 0.95,
      medianScore: 0.9,
      sampleCount: 12,
      stationaryMs: 2000,
      movingMs: 8000,
      bestTsMs: T0 + 9000,
      bestX: 0.25,
      bestW: 0.125,
    });
    const samples = db.db
      .select()
      .from(trackSamples)
      .where(eq(trackSamples.trackId, stored?.id ?? 0))
      .orderBy(asc(trackSamples.tsMs))
      .all();
    expect(samples.map((s) => s.tsMs)).toEqual([T0, T0 + 1000, T0 + 2000]);
    expect(samples[0]).toMatchObject({ x: 0.25, y: 0.5, w: 0.125, h: 0.25, stationary: false });
  });

  it("stores a replayed frame only once and still acks it", () => {
    const id = randomUUID();
    const frame = envelopes(
      trackStart(id, "fake-1", T0),
      trackUpdate(id, [sample(T0 + 1000)]),
      trackEnd(id, T0 + 5000),
      cameraState("fake-1", "analysing", null, T0),
    );
    const first = ingest.ingest(frame, BOOT_A);
    expect(first).toMatchObject({ upToSeq: frame[3]?.seq, applied: 4, duplicates: 0, failed: 0 });
    expect(first.cameraStates).toEqual([
      { cameraId: "fake-1", state: "analysing", reason: null, sinceMs: T0 },
    ]);
    const again = ingest.ingest(frame, BOOT_A);
    expect(again).toMatchObject({ upToSeq: frame[3]?.seq, applied: 0, duplicates: 4 });
    expect(again.events).toEqual([]);
    expect(again.cameraStates).toEqual([]);
    expect(db.db.select().from(tracks).all()).toHaveLength(1);
    expect(db.db.select().from(trackSamples).all()).toHaveLength(2);
    expect(db.db.select().from(eventsIn).all()).toHaveLength(4);
  });

  it("skips live-only bodies, unknown tracks and unknown cameras", () => {
    const live = ingest.ingest(envelopes(health([])), BOOT_A);
    expect(live).toMatchObject({ upToSeq: null, applied: 0 });
    const ghost = randomUUID();
    const out = ingest.ingest(
      envelopes(
        trackUpdate(ghost, [sample(T0)]),
        trackEnd(ghost, T0),
        trackStart(randomUUID(), "no-such-camera", T0),
      ),
      BOOT_A,
    );
    expect(out).toMatchObject({ applied: 3, failed: 0, events: [] });
    expect(db.db.select().from(tracks).all()).toEqual([]);
    // Recorded, so a replay is skipped without another look.
    expect(db.db.select().from(eventsIn).all()).toHaveLength(3);
  });

  it("records zone visits and closes the open ones when the track ends", () => {
    const zone = db.db
      .insert(zones)
      .values({
        cameraId: "fake-1",
        name: "sofa",
        kind: "include",
        polygon: "[[0,0],[1,0],[1,1]]",
        createdMs: T0,
        updatedMs: T0,
      })
      .returning({ id: zones.id })
      .get();
    const id = randomUUID();
    ingest.ingest(
      envelopes(
        trackStart(id, "fake-1", T0),
        trackUpdate(
          id,
          [],
          [
            { zoneId: zone.id, kind: "enter", tsMs: T0 + 1000 },
            { zoneId: zone.id, kind: "exit", tsMs: T0 + 3000 },
            { zoneId: zone.id, kind: "enter", tsMs: T0 + 4000 },
            { zoneId: 999, kind: "enter", tsMs: T0 + 4000 },
          ],
        ),
        trackEnd(id, T0 + 6000),
      ),
      BOOT_A,
    );
    const visits = db.db
      .select({ enterMs: trackZones.enterMs, exitMs: trackZones.exitMs })
      .from(trackZones)
      .orderBy(asc(trackZones.enterMs))
      .all();
    expect(visits).toEqual([
      { enterMs: T0 + 1000, exitMs: T0 + 3000 },
      { enterMs: T0 + 4000, exitMs: T0 + 6000 },
    ]);
  });

  it("closes the tracks a new daemon boot cannot own, and lets their real end replace it", () => {
    const fromA = randomUUID();
    const replayedOld = randomUUID();
    const current = randomUUID();
    ingest.ingest(
      envelopes(trackStart(fromA, "fake-1", T0), trackUpdate(fromA, [sample(T0 + 3000)])),
      BOOT_A,
    );
    // Boot B was spawned at T0 + 10 s; its connection replays an older start and sends its own.
    const cutoff = T0 + 10_000;
    ingest.ingest(
      envelopes(
        trackStart(replayedOld, "fake-2", T0 + 2000),
        trackStart(current, "fake-2", T0 + 12_000),
      ),
      BOOT_B,
    );
    const events = ingest.closeStaleTracks(BOOT_B, cutoff);
    expect(events.map((e) => e.type)).toEqual(["track.ended", "track.ended"]);
    expect(trackRow(db, fromA)).toMatchObject({
      endMs: T0 + 3000,
      endReason: "daemon_restart",
    });
    expect(trackRow(db, replayedOld)).toMatchObject({
      endMs: T0 + 2000,
      endReason: "daemon_restart",
    });
    expect(trackRow(db, current)).toMatchObject({ endMs: null, endReason: null });
    expect(ingest.closeStaleTracks(BOOT_B, cutoff)).toEqual([]); // idempotent

    // A late update keeps the end at the last sighting; the real end then replaces it, and is
    // not announced again.
    ingest.ingest(envelopes(trackUpdate(fromA, [sample(T0 + 4000)])), BOOT_B);
    expect(trackRow(db, fromA)).toMatchObject({ endMs: T0 + 4000, endReason: "daemon_restart" });
    const real = ingest.ingest(envelopes(trackEnd(fromA, T0 + 5000)), BOOT_B);
    expect(real.events).toEqual([]);
    expect(trackRow(db, fromA)).toMatchObject({ endMs: T0 + 5000, endReason: "lost" });
    // Any other end is final.
    ingest.ingest(envelopes(trackEnd(fromA, T0 + 9000, { reason: "shutdown" })), BOOT_B);
    expect(trackRow(db, fromA)).toMatchObject({ endMs: T0 + 5000, endReason: "lost" });
  });

  it("follows the class of a dog/cat track through track.update and track.end", () => {
    const id = randomUUID();
    ingest.ingest(envelopes(trackStart(id, "fake-1", T0, { class: "cat" })), BOOT_A);
    expect(trackRow(db, id)).toMatchObject({ class: "cat" });
    // A class change alone (no samples) still updates the row.
    const flip = ingest.ingest(envelopes(trackUpdate(id, [], [], "dog")), BOOT_A);
    expect(trackRow(db, id)).toMatchObject({ class: "dog", sampleCount: 1 });
    // ...and is announced, so the web refreshes a live track list.
    expect(flip.events).toEqual([
      { type: "track.updated", cameraId: "fake-1", trackId: trackRow(db, id)?.id, class: "dog" },
    ]);
    // The same class again announces nothing.
    const same = ingest.ingest(envelopes(trackUpdate(id, [sample(T0 + 1000)], [], "dog")), BOOT_A);
    expect(same.events).toEqual([]);
    expect(trackRow(db, id)).toMatchObject({ class: "dog", sampleCount: 2 });
    ingest.ingest(envelopes(trackEnd(id, T0 + 10_000, { class: "cat" })), BOOT_A);
    expect(trackRow(db, id)).toMatchObject({ class: "cat", endMs: T0 + 10_000 });
    ingest.ingest(envelopes(trackEnd(id, T0 + 10_000, { class: "dog" })), BOOT_A);
    // An end is final.
    expect(trackRow(db, id)).toMatchObject({ class: "cat", endMs: T0 + 10_000 });
  });

  it("skips a message that cannot be stored and keeps the rest of the frame", () => {
    db.sqlite.exec(`CREATE TRIGGER poison BEFORE INSERT ON track_samples
      WHEN NEW.score = 0.125 BEGIN SELECT RAISE(ABORT, 'poison'); END`);
    const id = randomUUID();
    const frame = envelopes(
      trackStart(id, "fake-1", T0),
      trackUpdate(id, [sample(T0 + 1000, { score: 0.125 })]),
      trackUpdate(id, [sample(T0 + 2000)]),
    );
    const out = ingest.ingest(frame, BOOT_A);
    expect(out).toMatchObject({ upToSeq: frame[2]?.seq, applied: 2, failed: 1 });
    expect(out.events).toHaveLength(1);
    expect(trackRow(db, id)).toMatchObject({ sampleCount: 2, lastSeenMs: T0 + 2000 });
    // The poisoned envelope is not in events_in: a replay tries it again (and acks it again).
    expect(db.db.select().from(eventsIn).all()).toHaveLength(2);
  });

  it("throws IngestError when nothing of the frame can be stored", () => {
    db.sqlite.exec("DROP TABLE events_in");
    expect(() =>
      ingest.ingest(envelopes(cameraState("fake-1", "analysing", null, T0)), BOOT_A),
    ).toThrow(IngestError);
  });
});

describe("ingest identity hook", () => {
  let db: DbHandle;
  beforeEach(() => {
    db = memoryDb();
    reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, T0);
  });
  afterEach(() => db.sqlite.close());

  it("reports touched tracks and stores the frame even when the identity work throws", () => {
    const calls: unknown[] = [];
    const ingest = createIngest({
      db,
      log: silentLogger(),
      clock: { now: () => T0 },
      identity: {
        modelKey: (name) => name,
        inFrame: (_conn, frame) => {
          calls.push(frame);
          throw new Error("boom");
        },
      },
    });
    const id = randomUUID();
    const first = ingest.ingest(envelopes(trackStart(id, "fake-1", T0)), BOOT_A);
    const stored = trackRow(db, id);
    expect(first.startedTracks).toEqual([stored?.id]);
    expect(calls).toEqual([]); // nothing embedded or ended: no identity work
    const out = ingest.ingest(envelopes(trackEnd(id, T0 + 10_000)), BOOT_A);
    expect(out.failed).toBe(0);
    expect(out.endedTracks).toEqual([stored?.id]);
    expect(calls).toHaveLength(1);
    expect(trackRow(db, id)?.endMs).toBe(T0 + 10_000);
  });
});
