// Shared setup of the audio route tests: an app over test services, episode rows and a
// synthetic recorded segment made with ffmpeg's lavfi sources (no real recordings).
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { barkEpisodes, type Db, recordingSegments } from "@doggodash/db";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Core, Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { recorderPath } from "../playback/helpers.js";

export const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
export const AUTH = { cookie: "dd_session=good" };
export const WRITE = { ...AUTH, "x-doggodash": "1", "content-type": "application/json" };

export interface AudioApp {
  dir: string;
  services: Services;
  app: FastifyInstance;
  get(url: string): Promise<LightMyRequestResponse>;
  send(
    method: "POST" | "PATCH" | "DELETE",
    url: string,
    body?: unknown,
  ): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

export async function audioApp(
  options: Parameters<typeof buildHttpServer>[1] & object = {},
): Promise<AudioApp> {
  const { dir, cleanup } = tempDir("dd-audio-routes-");
  const services = testServices(dir, {
    areas: (core: Core) => ({
      auth: {
        ...createAuth(core),
        async authenticate(request: { headers: { cookie?: string | undefined } }) {
          return request.headers.cookie?.includes("dd_session=good")
            ? { id: 1, username: "admin" }
            : null;
        },
      },
    }),
  });
  reconcileCameras(services.db.db, services.cameras, T0);
  const app = await buildHttpServer(services, { webRoot: null, ...options });
  return {
    dir,
    services,
    app,
    get: (url) => app.inject({ method: "GET", url, headers: AUTH }),
    send: (method, url, body) =>
      app.inject({
        method,
        url,
        headers: body === undefined ? { ...AUTH, "x-doggodash": "1" } : WRITE,
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      }),
    async close() {
      await app.close();
      await services.scheduler.stop();
      services.db.sqlite.close();
      cleanup();
    },
  };
}

let uuidCounter = 0;

export interface EpisodeSpec {
  cameraId?: string;
  startMs: number;
  endMs?: number | null;
  kind?: "bark" | "howl" | "whine" | "growl";
  review?: "unreviewed" | "confirmed" | "corrected" | "rejected";
  barkCount?: number | null;
  duplicateOfId?: number | null;
  scores?: object | null;
  peaks?: object | null;
}

export function insertEpisode(db: Db, spec: EpisodeSpec): number {
  uuidCounter += 1;
  const endMs = spec.endMs === undefined ? spec.startMs + 3000 : spec.endMs;
  return db
    .insert(barkEpisodes)
    .values({
      uuid: `ep-${uuidCounter}`,
      cameraId: spec.cameraId ?? "fake-1",
      bootId: "boot-1",
      startMs: spec.startMs,
      endMs,
      kind: spec.kind ?? "bark",
      endReason: endMs === null ? null : "quiet",
      barkCount: endMs === null ? null : (spec.barkCount ?? 2),
      tagger: "yamnet",
      review: spec.review ?? "unreviewed",
      duplicateOfId: spec.duplicateOfId ?? null,
      scores: spec.scores ? JSON.stringify(spec.scores) : null,
      peaks: spec.peaks ? JSON.stringify(spec.peaks) : null,
      createdMs: spec.startMs,
    })
    .returning({ id: barkEpisodes.id })
    .get().id;
}

/** A segment of `seconds` s with a 440 Hz tone (and black video), indexed as recorded at startMs. */
export function insertToneSegment(
  services: Services,
  startMs: number,
  seconds: number,
  cameraId = "fake-1",
): string {
  const path = recorderPath(cameraId, startMs);
  const file = join(services.config.recordings.dir, path);
  mkdirSync(dirname(file), { recursive: true });
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=16000:duration=${seconds}`,
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=64x64:r=5:d=${seconds}`,
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);
  services.db.db
    .insert(recordingSegments)
    .values({
      cameraId,
      streamKind: "main",
      path,
      startMs,
      endMs: startMs + seconds * 1000,
      durationMs: seconds * 1000,
      bytes: 1000,
      audioCodec: "aac",
      hasGap: false,
      runId: "run-1",
      createdMs: startMs,
    })
    .run();
  return file;
}
