// Synthetic behaviour rows for the phase 6 tests: behaviour samples of a track at 2 Hz (seeded
// unit vectors, optional poses), scored windows and a behaviour service on an in-memory
// database. No real footage or names ("Dog A" / "Dog B" only).
import { randomUUID } from "node:crypto";
import { behaviourSamples, behaviourWindows, type Db } from "@doggodash/db";
import {
  defaultBehaviourSettings,
  defaultVlmSettings,
  type ServerEvent,
  type Settings,
} from "@doggodash/shared";
import type { BehaviourHeadInfo } from "@doggodash/shared/daemon";
import { halfBlob, poseBlob } from "../../src/behaviour/codec.js";
import { createBehaviour } from "../../src/behaviour/index.js";
import { EventBus } from "../../src/http/events.js";
import type { Scheduler } from "../../src/scheduler.js";
import { silentLogger } from "../helpers.js";
import { near, rng, setupDb, T0 } from "../identity/fixture.js";

export { T0 };

export const SHA_A = "a".repeat(64);
export const SHA_B = "b".repeat(64);

export function head(sha256 = SHA_A): BehaviourHeadInfo {
  return {
    version: 1,
    sha256,
    classes: ["eating", "digging", "toileting", "other"],
    windowSteps: 6,
    stepHz: 2,
  };
}

/** 17 keypoints inside the box: nose below the neck when `down`. */
export function keypoints(
  box: { x: number; y: number; w: number; h: number },
  down = true,
): [number, number, number][] {
  return Array.from({ length: 17 }, (_, k) => {
    const y = k === 2 ? (down ? 0.9 : 0.1) : 0.5;
    return [box.x + box.w * 0.5, box.y + box.h * y, 0.9] as [number, number, number];
  });
}

export interface SampleSpec {
  cameraId?: string;
  stepMs?: number;
  /** Indexes left out (missing steps). */
  skip?: number[];
  pose?: boolean;
  model?: string;
  speed?: number | null;
  seed?: number;
}

/** `n` behaviour samples of the track from `startMs`, every stepMs (default 500). */
export function insertSamples(
  db: Db,
  trackId: number,
  startMs: number,
  n: number,
  spec: SampleSpec = {},
): void {
  const random = rng(spec.seed ?? trackId);
  const rows = [];
  for (let i = 0; i < n; i++) {
    if (spec.skip?.includes(i)) continue;
    const box = { x: 0.2 + i * 0.001, y: 0.3, w: 0.2, h: 0.1 };
    const pose = spec.pose ? poseBlob(keypoints(box)) : null;
    rows.push({
      uuid: randomUUID(),
      trackId,
      cameraId: spec.cameraId ?? "fake-1",
      tsMs: startMs + i * (spec.stepMs ?? 500),
      ...box,
      speed: spec.speed === undefined ? 0.1 : spec.speed,
      stationary: true,
      posture: JSON.stringify({ lying: 0, sitting: 0.1, standing: 0.8, other: 0.1 }),
      model: spec.model ?? "fake",
      dim: 384,
      vector: halfBlob(near(0, random)),
      pose,
      poseModel: pose ? "fake" : null,
      createdMs: startMs,
    });
  }
  if (rows.length > 0) db.insert(behaviourSamples).values(rows).run();
}

export function insertWindow(
  db: Db,
  trackId: number,
  startMs: number,
  scores: Partial<Record<"eating" | "digging" | "toileting" | "other", number>>,
  headSha = SHA_A,
): void {
  db.insert(behaviourWindows)
    .values({
      trackId,
      startMs,
      endMs: startMs + 3000,
      headSha,
      scores: JSON.stringify({ eating: 0, digging: 0, toileting: 0, other: 0, ...scores }),
      scoredMs: startMs,
    })
    .run();
}

export function behaviourHarness(exportsDir = "/tmp/unused-exports") {
  const db = setupDb();
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const now = { ms: T0 + 3_600_000 };
  const settings = {
    analytics: { behaviour: defaultBehaviourSettings() },
    vlm: defaultVlmSettings(),
  } as unknown as Settings;
  const service = createBehaviour({
    db,
    log: silentLogger(),
    clock: { now: () => now.ms },
    events: bus,
    // start() registers its tasks; the tests drive scoreNow() / prune() themselves.
    scheduler: {
      every: (name: string) => ({ name, cancel() {}, runNow: async () => {} }),
    } as unknown as Scheduler,
    settings: { get: () => settings },
    paths: { exportsDir },
  });
  return { db, bus, events, now, settings, service };
}
