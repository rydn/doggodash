import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog } from "@doggodash/db";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { FIXTURES, fixturePath, insertCamera, insertSegment, installFixtures } from "./helpers.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/** Auth stand-in: cookie dd_session=good is a session of user 1. */
function fakeAuth(core: Parameters<typeof createAuth>[0]) {
  return {
    auth: {
      ...createAuth(core),
      async authenticate(request: { headers: { cookie?: string | undefined } }) {
        return request.headers.cookie?.includes("dd_session=good")
          ? { id: 1, username: "admin" }
          : null;
      },
    },
  };
}

const AUTH = { cookie: "dd_session=good" };
const POST = { ...AUTH, "x-doggodash": "1", "content-type": "application/json" };
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const GAP_MS = 30_000;

describe("playback routes", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  let recDir: string;
  let fx: ReturnType<typeof installFixtures>;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir("dd-playback-"));
    services = testServices(dir, { areas: fakeAuth });
    recDir = services.config.recordings.dir;
    insertCamera(services.db.db, "fake-1");
    fx = installFixtures(services.db.db, recDir, T0, { gapMs: GAP_MS });
    app = await buildHttpServer(services, { webRoot: null });
    await services.playback.start();
  });
  afterEach(async () => {
    await services.playback.stop();
    await services.scheduler.stop();
    await app.close();
    services.db.sqlite.close();
    cleanup();
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url, headers: { ...AUTH, ...headers } });

  it("every route needs a session", async () => {
    for (const url of [
      `/api/recordings/fake-1/timeline?from=${T0}&to=${T0 + 60_000}`,
      `/api/recordings/segments/${fx.ids[0]}/file`,
      `/api/recordings/fake-1/vod.m3u8?from=${T0}&to=${T0 + 60_000}`,
    ]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
  });

  it("timeline returns segments and gaps; unknown cameras are 404", async () => {
    const end = T0 + 5120 + 4024 + GAP_MS + 3000;
    const res = await get(`/api/recordings/fake-1/timeline?from=${T0 - 10_000}&to=${end}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.segments.map((s: { id: number }) => s.id)).toEqual(fx.ids);
    expect(body.segments[2]).toMatchObject({ stream: "main", hasGap: true });
    expect(body.gaps).toEqual([
      { startMs: T0 - 10_000, endMs: T0 },
      { startMs: T0 + 9144, endMs: T0 + 9144 + GAP_MS },
    ]);
    expect((await get(`/api/recordings/nope/timeline?from=1&to=2`)).statusCode).toBe(404);
    expect((await get(`/api/recordings/fake-1/timeline?from=2&to=1`)).statusCode).toBe(400);
  });

  it("days and at", async () => {
    const days = await get(
      `/api/recordings/fake-1/days?from=${T0 - 86_400_000}&to=${T0 + 86_400_000}`,
    );
    expect(days.json()).toEqual([
      { day: "2026-12-01", bytes: FIXTURES.reduce((n, f) => n + f.size, 0), recordedMs: 12_144 },
    ]);
    const at = await get(`/api/recordings/fake-1/at?t=${T0 + 6000}`);
    expect(at.json()).toEqual({ segmentId: fx.ids[1], offsetMs: 880 });
    const miss = await get(`/api/recordings/fake-1/at?t=${T0 + 10_000}`);
    expect(miss.statusCode).toBe(404);
    expect(miss.json()).toEqual({
      error: { code: "not_found", message: "nothing recorded at that time" },
      nextStartMs: fx.starts[2],
    });
    const after = await get(`/api/recordings/fake-1/at?t=${T0 + 3_600_000}`);
    expect(after.statusCode).toBe(404);
    expect(after.json()).not.toHaveProperty("nextStartMs");
  });

  it("serves segment files whole and with Range (206, 416)", async () => {
    const bytes = readFileSync(fixturePath("seg-0.mp4"));
    const whole = await get(`/api/recordings/segments/${fx.ids[0]}/file`);
    expect(whole.statusCode).toBe(200);
    expect(whole.headers["content-type"]).toBe("video/mp4");
    expect(whole.headers["accept-ranges"]).toBe("bytes");
    expect(whole.headers["cache-control"]).toBe("private, max-age=86400, immutable");
    expect(whole.rawPayload.equals(bytes)).toBe(true);

    const part = await get(`/api/recordings/segments/${fx.ids[0]}/file`, {
      range: "bytes=1214-1300",
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 1214-1300/${bytes.length}`);
    expect(part.headers["content-type"]).toBe("video/mp4");
    expect(part.rawPayload.equals(bytes.subarray(1214, 1301))).toBe(true);

    const bad = await get(`/api/recordings/segments/${fx.ids[0]}/file`, {
      range: `bytes=${bytes.length + 10}-`,
    });
    expect(bad.statusCode).toBe(416);
    expect(bad.headers["content-range"]).toBe(`bytes */${bytes.length}`);

    const head = await app.inject({
      method: "HEAD",
      url: `/api/recordings/segments/${fx.ids[0]}/file`,
      headers: AUTH,
    });
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(bytes.length));
  });

  it("never takes the file path from the URL", async () => {
    // A secret next to the recordings dir that traversal attempts would aim for.
    writeFileSync(join(dir, "secret.txt"), "top secret");
    for (const url of [
      "/api/recordings/segments/..%2F..%2Fsecret.txt/file",
      "/api/recordings/segments/../../secret.txt/file",
      `/api/recordings/segments/${fx.ids[0]}%2F..%2F..%2Fsecret.txt/file`,
      "/api/recordings/segments/0/file",
      "/api/recordings/segments/-1/file",
    ]) {
      const res = await get(url);
      expect([400, 404], url).toContain(res.statusCode);
      expect(res.body, url).not.toContain("top secret");
    }
    expect((await get("/api/recordings/segments/999/file")).statusCode).toBe(404);

    // Even a tampered database row cannot leave the recordings dir.
    const evil = insertSegment(services.db.db, {
      path: "../secret.txt",
      startMs: T0 - 600_000,
      durationMs: 1000,
    });
    const res = await get(`/api/recordings/segments/${evil}/file`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("top secret");
  });

  it("answers 404 when the indexed file is gone", async () => {
    rmSync(join(recDir, fx.paths[0] as string));
    const res = await get(`/api/recordings/segments/${fx.ids[0]}/file`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: "not_found", message: "not found" } });
  });

  it("builds the VOD playlist from the files, skipping missing ones", async () => {
    const res = await get(`/api/recordings/fake-1/vod.m3u8?from=${T0}&to=${T0 + 3_600_000}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/vnd.apple.mpegurl");
    const lines = res.body.split("\n");
    expect(lines.slice(0, 6)).toEqual([
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      "#EXT-X-TARGETDURATION:63",
      "#EXT-X-MEDIA-SEQUENCE:0",
      "#EXT-X-INDEPENDENT-SEGMENTS",
    ]);
    const url0 = `/api/recordings/segments/${fx.ids[0]}/file`;
    expect(lines.slice(6, 11)).toEqual([
      `#EXT-X-MAP:URI="${url0}",BYTERANGE="1214@0"`,
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:00.000Z",
      "#EXTINF:5.120,",
      `#EXT-X-BYTERANGE:${85531 - 1214}@1214`,
      url0,
    ]);
    expect(lines.filter((l) => l === "#EXT-X-DISCONTINUITY")).toHaveLength(2);
    expect(res.body).toContain(
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(fx.starts[2] as number).toISOString()}`,
    );
    expect(res.body.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true);

    // Every byte range of the playlist is servable by the segment route.
    const range = await get(url0, { range: "bytes=0-1213" });
    expect(range.statusCode).toBe(206);
    expect(range.rawPayload.subarray(4, 8).toString("latin1")).toBe("ftyp");

    rmSync(join(recDir, fx.paths[1] as string));
    const fewer = await get(`/api/recordings/fake-1/vod.m3u8?from=${T0 + 6000}&to=${T0 + 9000}`);
    expect(fewer.statusCode).toBe(404);
    const rest = await get(`/api/recordings/fake-1/vod.m3u8?from=${T0}&to=${T0 + 3_600_000}`);
    expect(rest.body.match(/^#EXTINF/gm)).toHaveLength(2);

    const span = await get(`/api/recordings/fake-1/vod.m3u8?from=${T0}&to=${T0 + 7 * 3_600_000}`);
    expect(span.statusCode).toBe(400);
  });

  it("clip export: validation, 404 without footage, status, audit, unknown clip", async () => {
    const post = (body: unknown) =>
      app.inject({
        method: "POST",
        url: "/api/clips",
        headers: POST,
        payload: JSON.stringify(body),
      });
    expect(
      (await post({ cameraId: "fake-1", fromMs: T0, toMs: T0 + 31 * 60_000 })).statusCode,
    ).toBe(400);
    const none = await post({ cameraId: "fake-1", fromMs: T0 - 60_000, toMs: T0 - 1000 });
    expect(none.statusCode).toBe(404);
    expect(none.json().error.code).toBe("no_recordings");
    expect((await post({ cameraId: "nope", fromMs: T0, toMs: T0 + 1000 })).statusCode).toBe(404);
    expect((await get("/api/clips/AAAAAAAAAAAAAAAA")).statusCode).toBe(404);
    expect((await get("/api/clips/AAAAAAAAAAAAAAAA/file")).statusCode).toBe(404);
    // Escapes in the path are never canonical: refused by the HTTP platform before validation.
    expect((await get("/api/clips/..%2F..%2Fsecret/file")).statusCode).toBe(404);
  });

  it.skipIf(!hasFfmpeg)("clip export end to end", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/clips",
      headers: POST,
      payload: JSON.stringify({ cameraId: "fake-1", fromMs: T0 + 3000, toMs: T0 + 8000 }),
    });
    expect(res.statusCode).toBe(202);
    const { clipId } = res.json() as { clipId: string };

    let status = (await get(`/api/clips/${clipId}`)).json();
    for (let i = 0; i < 100 && (status.state === "queued" || status.state === "running"); i++) {
      if (status.state === "running") {
        const early = await get(`/api/clips/${clipId}/file`);
        expect(early.statusCode).toBe(409);
      }
      await new Promise((r) => setTimeout(r, 50));
      status = (await get(`/api/clips/${clipId}`)).json();
    }
    expect(status).toMatchObject({ clipId, state: "done" });

    const file = await get(`/api/clips/${clipId}/file`);
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("video/mp4");
    expect(file.headers["content-disposition"]).toMatch(
      /^attachment; filename="fake-1-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.mp4"$/,
    );
    expect(file.rawPayload.length).toBe(status.bytes);

    const audit = services.db.db.select().from(auditLog).all();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "clip.export",
      actor: "user",
      userId: 1,
      cameraId: "fake-1",
    });
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toEqual({
      clipId,
      fromMs: T0 + 3000,
      toMs: T0 + 8000,
      segments: 2,
    });
  });

  it("start schedules the export cleanup; status reports running", () => {
    expect(services.scheduler.names).toContain("playback.exports-cleanup");
    expect(services.playback.status()).toEqual({
      name: "playback",
      state: "running",
      detail: null,
    });
  });
});
