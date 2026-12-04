import { randomUUID } from "node:crypto";
import { audioCoverage, barkEpisodes, type DbHandle, eventsIn } from "@doggodash/db";
import type { DaemonEnvelope, DaemonMessage } from "@doggodash/shared/daemon";
import { isSpooled } from "@doggodash/shared/daemon";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIngest, type Ingest } from "../../src/analytics/ingest.js";
import { closeStaleEpisodes } from "../../src/audio/ingest.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { audioState, barkEnd, barkStart, trackEnd, trackStart } from "../analytics/fake-daemon.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";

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

function episode(db: DbHandle, uuid: string) {
  return db.db.select().from(barkEpisodes).where(eq(barkEpisodes.uuid, uuid)).get();
}

describe("audio ingest", () => {
  let db: DbHandle;
  let ingest: Ingest;
  let now: number;
  let tagger: string;

  beforeEach(() => {
    db = memoryDb();
    reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, T0);
    now = T0 + 100_000;
    tagger = "yamnet";
    ingest = createIngest({
      db,
      log: silentLogger(),
      clock: { now: () => now },
      audio: () => ({ attributionWindowMs: 5000, tagger }),
    });
  });
  afterEach(() => db.sqlite.close());

  it("opens an episode on bark.start and fills it on bark.end", () => {
    const id = randomUUID();
    const first = ingest.ingest(envelopes(barkStart(id, "fake-1", T0, { kind: "howl" })), BOOT_A);
    const open = episode(db, id);
    expect(open).toMatchObject({
      cameraId: "fake-1",
      bootId: BOOT_A,
      startMs: T0,
      endMs: null,
      endReason: null,
      kind: "howl",
      tagger: "yamnet",
      attribution: "pending",
      review: "unreviewed",
      barkCount: null,
      createdMs: now,
    });
    expect(first.events).toEqual([
      { type: "bark.started", cameraId: "fake-1", episodeId: open?.id, kind: "howl", startMs: T0 },
    ]);

    const end = barkEnd(id, "fake-1", T0, T0 + 4000, { kind: "bark", tagger: "tone" });
    const second = ingest.ingest(envelopes(end), BOOT_A);
    expect(second.events).toEqual([
      { type: "bark.ended", cameraId: "fake-1", episodeId: open?.id },
    ]);
    const closed = episode(db, id);
    expect(closed).toMatchObject({
      endMs: T0 + 4000,
      endReason: "quiet",
      kind: "bark",
      tagger: "tone",
      barkCount: 3,
      windows: 4,
      positiveWindows: 3,
      peakScore: 0.9,
      meanScore: 0.7,
      confidence: 0.8,
      peakDbfs: -12,
      clipStartMs: T0 - 3000,
      clipEndMs: T0 + 6000,
      attribution: "unattributed",
      attributionConfidence: 0,
      attributionCandidates: 0,
      trackId: null,
    });
    expect(JSON.parse(closed?.scores ?? "null")).toMatchObject({ hopMs: 480, firstMs: T0 });
    expect(JSON.parse(closed?.peaks ?? "null")).toMatchObject({ dog: 0.95 });
  });

  it("stores a bark.end whose start is missing whole, and replays only once", () => {
    const id = randomUUID();
    const frame = envelopes(barkEnd(id, "fake-2", T0, T0 + 2000));
    const out = ingest.ingest(frame, BOOT_B);
    const row = episode(db, id);
    expect(row).toMatchObject({ bootId: BOOT_B, startMs: T0, endMs: T0 + 2000, tagger: "tone" });
    expect(out.events).toEqual([{ type: "bark.ended", cameraId: "fake-2", episodeId: row?.id }]);
    const again = ingest.ingest(frame, BOOT_B);
    expect(again.duplicates).toBe(1);
    expect(again.events).toEqual([]);
    expect(db.db.select().from(barkEpisodes).all()).toHaveLength(1);
  });

  it("skips episodes of unknown cameras but records the envelope", () => {
    const out = ingest.ingest(
      envelopes(barkStart(randomUUID(), "nope", T0), barkEnd(randomUUID(), "nope", T0, T0 + 1000)),
      BOOT_A,
    );
    expect(out.applied).toBe(2);
    expect(db.db.select().from(barkEpisodes).all()).toEqual([]);
    expect(db.db.select().from(eventsIn).all()).toHaveLength(2);
  });

  it("resolves continuation_of from the earlier episode's uuid", () => {
    const a = randomUUID();
    const b = randomUUID();
    ingest.ingest(
      envelopes(
        barkStart(a, "fake-1", T0),
        barkEnd(a, "fake-1", T0, T0 + 1_800_000, { endReason: "max_duration" }),
        barkStart(b, "fake-1", T0 + 1_800_000, { continuationOf: a }),
      ),
      BOOT_A,
    );
    const first = episode(db, a);
    expect(episode(db, b)?.continuationOfId).toBe(first?.id);
    ingest.ingest(
      envelopes(barkEnd(b, "fake-1", T0 + 1_800_000, T0 + 1_810_000, { continuationOf: a })),
      BOOT_A,
    );
    expect(episode(db, b)?.continuationOfId).toBe(first?.id);
  });

  it("hands audio.state changes back in order", () => {
    const out = ingest.ingest(
      envelopes(
        audioState("fake-1", "starting", null, T0),
        audioState("fake-1", "listening", null, T0 + 500),
      ),
      BOOT_A,
    );
    expect(out.audioStates).toEqual([
      { cameraId: "fake-1", state: "starting", reason: null, atMs: T0 },
      { cameraId: "fake-1", state: "listening", reason: null, atMs: T0 + 500 },
    ]);
  });

  it("attributes at bark.end and re-attributes when a dog track starts later", () => {
    const ep = randomUUID();
    ingest.ingest(
      envelopes(barkStart(ep, "fake-1", T0), barkEnd(ep, "fake-1", T0, T0 + 2000)),
      BOOT_A,
    );
    expect(episode(db, ep)?.attribution).toBe("unattributed");
    // A dog on the other camera 3 s later: within the 5 s window.
    const other = randomUUID();
    const out = ingest.ingest(envelopes(trackStart(other, "fake-2", T0 + 5000)), BOOT_A);
    const row = episode(db, ep);
    expect(row).toMatchObject({ attribution: "other_camera", attributionCandidates: 1 });
    expect(out.events).toContainEqual({ type: "bark.updated", episodeId: row?.id });
    // Then one on the episode's own camera: visible.
    const own = randomUUID();
    ingest.ingest(envelopes(trackStart(own, "fake-1", T0 + 1000)), BOOT_A);
    expect(episode(db, ep)).toMatchObject({ attribution: "visible", attributionCandidates: 2 });
    // A cat track does not count; a track ending re-runs nothing for a visible episode.
    const cat = randomUUID();
    const quiet = ingest.ingest(
      envelopes(trackStart(cat, "fake-1", T0, { class: "cat" }), trackEnd(own, T0 + 9000)),
      BOOT_A,
    );
    expect(quiet.events.filter((e) => e.type === "bark.updated")).toEqual([]);
  });

  it("marks the quieter of two overlapping episodes on different cameras as the duplicate", () => {
    const loud = randomUUID();
    const quiet = randomUUID();
    ingest.ingest(envelopes(barkEnd(loud, "fake-1", T0, T0 + 4000, { peakScore: 0.95 })), BOOT_A);
    const out = ingest.ingest(
      envelopes(barkEnd(quiet, "fake-2", T0 + 1000, T0 + 3000, { peakScore: 0.5 })),
      BOOT_A,
    );
    const loudRow = episode(db, loud);
    expect(episode(db, quiet)?.duplicateOfId).toBe(loudRow?.id);
    expect(loudRow?.duplicateOfId).toBeNull();
    expect(out.events.filter((e) => e.type === "bark.updated")).toEqual([]);

    // The louder one arriving second: the earlier one becomes the duplicate (bark.updated).
    const a = randomUUID();
    const b = randomUUID();
    ingest.ingest(
      envelopes(barkEnd(a, "fake-1", T0 + 60_000, T0 + 62_000, { peakScore: 0.4 })),
      BOOT_A,
    );
    const later = ingest.ingest(
      envelopes(barkEnd(b, "fake-2", T0 + 60_500, T0 + 62_500, { peakScore: 0.8 })),
      BOOT_A,
    );
    const aRow = episode(db, a);
    expect(aRow?.duplicateOfId).toBe(episode(db, b)?.id);
    expect(later.events).toContainEqual({ type: "bark.updated", episodeId: aRow?.id });

    // Under half of the shorter one in common: no duplicate.
    const c = randomUUID();
    const d = randomUUID();
    ingest.ingest(envelopes(barkEnd(c, "fake-1", T0 + 120_000, T0 + 124_000)), BOOT_A);
    ingest.ingest(envelopes(barkEnd(d, "fake-2", T0 + 123_000, T0 + 127_000)), BOOT_A);
    expect(episode(db, c)?.duplicateOfId).toBeNull();
    expect(episode(db, d)?.duplicateOfId).toBeNull();
  });

  describe("closeStaleEpisodes", () => {
    it("closes open episodes of another boot at the last listening coverage, together", () => {
      const old = randomUUID();
      const mine = randomUUID();
      ingest.ingest(envelopes(barkStart(old, "fake-1", T0)), BOOT_A);
      ingest.ingest(envelopes(barkStart(mine, "fake-2", T0 + 50_000)), BOOT_B);
      db.db
        .insert(audioCoverage)
        .values([
          { cameraId: "fake-1", startMs: T0 - 60_000, endMs: T0 + 7000, state: "listening" },
          // The new boot's coverage (after the spawn) does not count.
          { cameraId: "fake-1", startMs: T0 + 40_000, endMs: T0 + 90_000, state: "listening" },
        ])
        .run();
      const events = closeStaleEpisodes(db, BOOT_B, T0 + 30_000, T0 + 30_000, 5000);
      const row = episode(db, old);
      expect(row).toMatchObject({
        endMs: T0 + 7000,
        endReason: "daemon_restart",
        attribution: "unattributed",
      });
      expect(events).toEqual([{ type: "bark.ended", cameraId: "fake-1", episodeId: row?.id }]);
      expect(episode(db, mine)).toMatchObject({ endMs: null, endReason: null });

      // A real end replaces the close-out.
      const out = ingest.ingest(envelopes(barkEnd(old, "fake-1", T0, T0 + 5000)), BOOT_B);
      expect(episode(db, old)).toMatchObject({ endMs: T0 + 5000, endReason: "quiet" });
      expect(out.events).toEqual([{ type: "bark.updated", episodeId: row?.id }]);
    });

    it("redraws duplicate links when the real end (higher peak) replaces the close-out", () => {
      const a = randomUUID();
      const b = randomUUID();
      ingest.ingest(envelopes(barkStart(a, "fake-1", T0)), BOOT_A);
      db.db
        .insert(audioCoverage)
        .values({ cameraId: "fake-1", startMs: T0 - 60_000, endMs: T0 + 5000, state: "listening" })
        .run();
      closeStaleEpisodes(db, BOOT_B, T0 + 30_000, T0 + 30_000, 5000);
      // B (0.6) arrives: the close-out (no peak, counted as 0) becomes B's duplicate.
      ingest.ingest(
        envelopes(barkEnd(b, "fake-2", T0 + 1000, T0 + 4000, { peakScore: 0.6 })),
        BOOT_B,
      );
      expect(episode(db, a)?.duplicateOfId).toBe(episode(db, b)?.id);

      // The real end of A (0.9) arrives: B is the quieter one now.
      const out = ingest.ingest(
        envelopes(barkEnd(a, "fake-1", T0, T0 + 5000, { peakScore: 0.9 })),
        BOOT_B,
      );
      const aRow = episode(db, a);
      const bRow = episode(db, b);
      expect(aRow?.duplicateOfId).toBeNull();
      expect(bRow?.duplicateOfId).toBe(aRow?.id);
      expect(out.events).toContainEqual({ type: "bark.updated", episodeId: bRow?.id });
    });

    it("closes replayed starts of an older boot (before the cutoff) at their start without coverage", () => {
      const replayed = randomUUID();
      ingest.ingest(envelopes(barkStart(replayed, "fake-2", T0)), BOOT_B);
      expect(closeStaleEpisodes(db, BOOT_B, T0 + 1, T0 + 1, 5000)).toHaveLength(1);
      expect(episode(db, replayed)).toMatchObject({ endMs: T0, endReason: "daemon_restart" });
      expect(closeStaleEpisodes(db, BOOT_B, T0 + 1, T0 + 1, 5000)).toEqual([]);
    });
  });
});
