import { spawnSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tracks } from "@doggodash/db";
import type { ServerEvent } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SEEK_END_MARGIN_MS,
  THUMB_WAIT_MS,
  Thumbnailer,
  type ThumbnailerOptions,
  thumbnailArgs,
  thumbnailCrop,
  thumbnailFile,
  thumbnailRelPath,
} from "../../src/analytics/thumbnails.js";
import type { ClipRunner } from "../../src/playback/clips.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { insertCamera, insertSegment, installFixtures, recorderPath } from "../playback/helpers.js";
import { insertTrack } from "./tracks-fixture.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);

describe("thumbnail geometry and arguments", () => {
  it("grows the box by 25 %, keeps at least 10 % of the frame and stays inside it", () => {
    const close = (box: { x: number; y: number; w: number; h: number }) =>
      Object.values(box).map((v) => Number(v.toFixed(6)));
    expect(close(thumbnailCrop({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }))).toEqual([
      0.375, 0.375, 0.25, 0.25,
    ]);
    expect(close(thumbnailCrop({ x: 0.5, y: 0.5, w: 0.01, h: 0.02 }))).toEqual([
      0.455, 0.46, 0.1, 0.1,
    ]);
    // At the bottom-right edge the crop shifts back into the frame.
    expect(close(thumbnailCrop({ x: 0.95, y: 0.9, w: 0.05, h: 0.1 }))).toEqual([
      0.9, 0.875, 0.1, 0.125,
    ]);
    expect(close(thumbnailCrop({ x: 0, y: 0, w: 1, h: 0.9 }))).toEqual([0, 0, 1, 1]);
  });

  it("seeks on the input, maps one video frame, crops to even sizes and scales to 240 px", () => {
    const args = thumbnailArgs("/r/a.mp4", 2345, { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, "/t/x.tmp");
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 4)).toEqual([
      "-ss",
      "2.345",
      "-i",
      "/r/a.mp4",
    ]);
    expect(args).toContain("0:v:0");
    expect(args[args.indexOf("-frames:v") + 1]).toBe("1");
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "crop=w=trunc(iw*0.3000/2)*2:h=trunc(ih*0.4000/2)*2:x=trunc(iw*0.1000):y=trunc(ih*0.2000)," +
        "scale=-2:240",
    );
    expect(args.at(-1)).toBe("/t/x.tmp");
    expect(thumbnailArgs("/r/a.mp4", -5, { x: 0, y: 0, w: 1, h: 1 }, "/o")).toContain("0.000");
  });

  it("lays files out by camera and UTC day and never resolves outside the root", () => {
    const uuid = "0192F3A4-1B2C-7D3E-8F40-123456789ABC";
    expect(thumbnailRelPath({ id: 7, uuid, cameraId: "fake-1", bestTsMs: T0 })).toBe(
      `fake-1/2026-12-01/${uuid.toLowerCase()}.jpg`,
    );
    expect(thumbnailRelPath({ id: 7, uuid: "../../x", cameraId: "c", bestTsMs: T0 })).toBe(
      "c/2026-12-01/track-7.jpg",
    );
    expect(thumbnailFile("/data/thumbnails", "c/2026-12-01/a.jpg")).toBe(
      "/data/thumbnails/c/2026-12-01/a.jpg",
    );
    expect(thumbnailFile("/data/thumbnails", "../secrets.yaml")).toBeNull();
    expect(thumbnailFile("/data/thumbnails", "/etc/passwd")).toBeNull();
  });
});

describe("Thumbnailer", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let now: number;
  let events: ServerEvent[];
  let thumbs: Thumbnailer | null;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-thumbs-"));
    services = testServices(dir);
    insertCamera(services.db.db, "fake-1");
    now = T0 + 60_000;
    events = [];
    services.events.subscribe((e) => events.push(e));
    thumbs = null;
  });
  afterEach(async () => {
    await thumbs?.stop();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const create = (options: Partial<ThumbnailerOptions> = {}) => {
    thumbs = new Thumbnailer({
      db: services.db,
      log: services.log,
      clock: { now: () => now },
      events: services.events,
      scheduler: services.scheduler,
      recordingsDir: services.config.recordings.dir,
      thumbnailsDir: services.paths.thumbnailsDir,
      ffmpeg: "ffmpeg",
      ...options,
    });
    thumbs.start();
    return thumbs;
  };
  const row = (id: number) =>
    services.db.db
      .select({ state: tracks.thumbState, path: tracks.thumbPath })
      .from(tracks)
      .where(eq(tracks.id, id))
      .get();
  const ended = (trackId: number) =>
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId });

  /** Writes a fake JPEG where ffmpeg would; records the arguments. */
  const fakeRunner = (calls: string[][], fail = false): ClipRunner => {
    return async (_ffmpeg, args) => {
      calls.push([...args]);
      if (fail) throw Object.assign(new Error("ffmpeg exited with code 1"), { stderr: "boom" });
      writeFileSync(args.at(-1) as string, "jpeg");
    };
  };

  it.skipIf(!hasFfmpeg)(
    "cuts the best frame from the recorded fMP4 segment with real ffmpeg",
    async () => {
      installFixtures(services.db.db, services.config.recordings.dir, T0);
      const t = create();
      const track = insertTrack(services.db.db, {
        startMs: T0 + 1000,
        bestTsMs: T0 + 2345,
        best: { x: 0.3, y: 0.3, w: 0.2, h: 0.3 },
      });
      // Best frame in the last 100 ms of seg-0 (no video frame starts there): the seek is
      // clamped to SEEK_END_MARGIN_MS before the end instead of failing.
      const late = insertTrack(services.db.db, { startMs: T0 + 4000, bestTsMs: T0 + 5100 });
      ended(track.id);
      ended(late.id);
      await t.idle();

      const stored = row(track.id);
      expect(stored).toMatchObject({ state: "done" });
      const file = join(services.paths.thumbnailsDir, stored?.path ?? "");
      expect(stored?.path).toBe(`fake-1/2026-12-01/${track.uuid}.jpg`);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
      expect(existsSync(`${file}.tmp`)).toBe(false);
      const probe = spawnSync("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,height",
        "-of",
        "csv=p=0",
        file,
      ]);
      expect(probe.stdout.toString().trim()).toBe("mjpeg,240");
      expect(row(late.id)).toMatchObject({ state: "done" });
      expect(events).toContainEqual({ type: "track.thumbnail", trackId: track.id });
      expect(SEEK_END_MARGIN_MS).toBeGreaterThan(100);
    },
  );

  it("waits for a closed segment, retries on segment.indexed and gives up with none", async () => {
    const calls: string[][] = [];
    const t = create({ run: fakeRunner(calls) });
    const waiting = insertTrack(services.db.db, { startMs: T0, bestTsMs: T0 + 30_000 });
    const never = insertTrack(services.db.db, { startMs: T0 + 300_000, bestTsMs: T0 + 300_000 });
    ended(waiting.id);
    ended(never.id);
    await t.idle();
    expect(calls).toHaveLength(0);
    expect(t.queued).toBe(2);

    // The recorder closes the segment that holds the best frame.
    const rel = recorderPath("fake-1", T0);
    const segmentId = insertSegment(services.db.db, { path: rel, startMs: T0, durationMs: 60_000 });
    services.events.emit({
      type: "segment.indexed",
      cameraId: "fake-1",
      segment: { id: segmentId, startMs: T0, endMs: T0 + 60_000, stream: "main", hasGap: false },
    });
    await t.idle();
    expect(calls).toHaveLength(1);
    const args = calls[0] ?? [];
    expect(args[args.indexOf("-ss") + 1]).toBe("30.000");
    expect(args[args.indexOf("-i") + 1]).toBe(join(services.config.recordings.dir, rel));
    expect(row(waiting.id)?.state).toBe("done");

    now += THUMB_WAIT_MS;
    await t.kick();
    expect(row(never.id)).toEqual({ state: "none", path: null });
    expect(t.queued).toBe(0);
  });

  it("marks a failed cut failed but keeps an earlier thumbnail", async () => {
    installFixtures(services.db.db, services.config.recordings.dir, T0);
    const calls: string[][] = [];
    const t = create({ run: fakeRunner(calls, true) });
    const fresh = insertTrack(services.db.db, { startMs: T0, bestTsMs: T0 + 1000 });
    const kept = insertTrack(services.db.db, {
      startMs: T0,
      bestTsMs: T0 + 2000,
      thumbState: "done",
      thumbPath: "fake-1/2026-12-01/x.jpg",
    });
    ended(fresh.id);
    ended(kept.id);
    await t.idle();
    expect(calls).toHaveLength(2);
    expect(row(fresh.id)?.state).toBe("failed");
    expect(row(kept.id)).toEqual({ state: "done", path: "fake-1/2026-12-01/x.jpg" });
  });

  it("the sweep queues pending ended tracks and open tracks older than 30 s", async () => {
    installFixtures(services.db.db, services.config.recordings.dir, T0);
    const calls: string[][] = [];
    const t = create({ run: fakeRunner(calls) });
    now = T0 + 40_000;
    const left = insertTrack(services.db.db, { startMs: T0, bestTsMs: T0 + 500 });
    const longOpen = insertTrack(services.db.db, {
      startMs: T0 + 1000,
      endMs: null,
      bestTsMs: T0 + 1500,
    });
    const youngOpen = insertTrack(services.db.db, {
      startMs: T0 + 20_000,
      endMs: null,
      bestTsMs: T0 + 2000,
    });
    await t.sweep();
    expect(row(left.id)?.state).toBe("done");
    expect(row(longOpen.id)?.state).toBe("done");
    expect(row(youngOpen.id)?.state).toBe("pending");
    expect(calls).toHaveLength(2);

    // The long track ends with the same best frame: no second cut.
    const end = (id: number, set: Partial<typeof tracks.$inferInsert>) =>
      services.db.db
        .update(tracks)
        .set({ endMs: T0 + 60_000, endReason: "lost", ...set })
        .where(eq(tracks.id, id))
        .run();
    end(longOpen.id, {});
    ended(longOpen.id);
    await t.idle();
    expect(calls).toHaveLength(2);

    // The younger one gets its first thumbnail once 30 s old, and is cut again when it ends
    // with a better frame than that one.
    now = T0 + 50_000;
    await t.sweep();
    expect(row(youngOpen.id)?.state).toBe("done");
    expect(calls).toHaveLength(3);
    end(youngOpen.id, { bestTsMs: T0 + 3000 });
    ended(youngOpen.id);
    await t.idle();
    expect(calls).toHaveLength(4);
    const last = calls[3] ?? [];
    expect(last[last.indexOf("-ss") + 1]).toBe("3.000");
  });

  it("keeps a job queued again while its track's cut is running", async () => {
    installFixtures(services.db.db, services.config.recordings.dir, T0);
    const calls: string[][] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = fakeRunner(calls);
    const t = create({
      run: async (ffmpeg, args, signal) => {
        await inner(ffmpeg, args, signal);
        if (calls.length === 1) await gate;
      },
    });
    now = T0 + 40_000;
    const open = insertTrack(services.db.db, { startMs: T0, endMs: null, bestTsMs: T0 + 500 });
    const sweeping = t.sweep();
    // Wait for the first cut to start; a fixed sleep raced on slow CI runners.
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5_000 });
    // The track ends with a better frame while the first cut is still running.
    services.db.db
      .update(tracks)
      .set({ endMs: T0 + 30_000, endReason: "lost", bestTsMs: T0 + 2500 })
      .where(eq(tracks.id, open.id))
      .run();
    ended(open.id);
    release();
    await sweeping;
    await t.idle();
    expect(calls).toHaveLength(2);
    const second = calls[1] ?? [];
    expect(second[second.indexOf("-ss") + 1]).toBe("2.500");
    expect(t.queued).toBe(0);
  });

  it("caps the queue; the rest stays pending for the sweep", async () => {
    const t = create({ run: fakeRunner([]), cap: 2 });
    const ids = [0, 1, 2].map((i) => insertTrack(services.db.db, { startMs: T0 + i * 1000 }).id);
    for (const id of ids) ended(id);
    await t.idle();
    expect(t.queued).toBe(2);
    expect(row(ids[2] ?? 0)?.state).toBe("pending");
  });
});
