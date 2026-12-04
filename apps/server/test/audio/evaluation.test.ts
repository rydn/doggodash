import { describe, expect, it } from "vitest";
import {
  type EvaluationInput,
  evaluate,
  manualItems,
  matchCount,
} from "../../src/audio/evaluation.js";

const H = 3_600_000;
const T = Math.floor(Date.UTC(2026, 11, 1, 10) / H) * H;

function input(over: Partial<EvaluationInput> = {}): EvaluationInput {
  return {
    spans: [{ cameraId: "c1", startMs: T, endMs: T + H }],
    episodes: [],
    labels: [],
    tolerancePct: 20,
    toleranceAbs: 1,
    dedupe: false,
    incompleteSpans: 0,
    unreviewed: 0,
    ...over,
  };
}
const label = (startMs: number, endMs: number, extra: object = {}) => ({
  cameraId: "c1",
  startMs,
  endMs,
  label: "bark",
  barkCount: null,
  ...extra,
});
const episode = (startMs: number, endMs: number | null, extra: object = {}) => ({
  cameraId: "c1",
  startMs,
  endMs,
  barkCount: 1,
  duplicateOfId: null,
  ...extra,
});

describe("evaluation", () => {
  it("merges manual labels closer than 5 s and ignores non-dog labels", () => {
    const items = manualItems([
      label(T, T + 1000),
      label(T + 4000, T + 5000, { barkCount: 3 }),
      label(T + 20_000, T + 21_000),
      label(T + 30_000, T + 31_000, { label: "not_dog" }),
    ]);
    expect(items.map((i) => [i.startMs - T, i.endMs - T, i.barks])).toEqual([
      [0, 5000, 4],
      [20_000, 21_000, 1],
    ]);
  });

  it("matches greedily by largest overlap, one to one", () => {
    const m = (s: number, e: number) => ({ cameraId: "c1", startMs: s, endMs: e, barks: 1 });
    expect(matchCount([m(0, 10), m(8, 20)], [m(9, 30)])).toBe(1);
    expect(matchCount([m(0, 10)], [m(10, 20)])).toBe(0);
    expect(matchCount([m(0, 10), m(20, 30)], [m(1, 9), m(21, 29)])).toBe(2);
  });

  it("counts an hour with 30+ minutes covered, within tolerance", () => {
    const res = evaluate(
      input({
        labels: [label(T + 1000, T + 2000), label(T + 60_000, T + 61_000)],
        episodes: [episode(T + 1000, T + 2500), episode(T + 60_500, T + 62_000)],
      }),
    );
    expect(res.hours).toEqual([
      {
        cameraId: "c1",
        hourStartMs: T,
        coveredMs: H,
        manualEpisodes: 2,
        detectedEpisodes: 2,
        manualBarks: 2,
        detectedBarks: 2,
        withinTolerance: true,
      },
    ]);
    expect(res.totals).toMatchObject({
      matched: 2,
      precision: 1,
      recall: 1,
      f1: 1,
      hoursWithin: 1,
    });
  });

  it("skips hours covered less than 30 minutes and clips to the spans", () => {
    const res = evaluate(
      input({
        spans: [{ cameraId: "c1", startMs: T, endMs: T + 29 * 60_000 }],
        episodes: [episode(T + 1000, T + 2000)],
      }),
    );
    expect(res.hours).toEqual([]);
    expect(res.totals).toMatchObject({ hours: 0, precision: null, recall: null, f1: null });
    const outside = evaluate(input({ episodes: [episode(T + H + 5, T + H + 50)] }));
    expect(outside.totals.detectedEpisodes).toBe(0);
  });

  it("flags an hour outside max(abs, pct) and applies dedupe", () => {
    const labels = Array.from({ length: 10 }, (_, i) =>
      label(T + i * 60_000, T + i * 60_000 + 500),
    );
    const episodes = Array.from({ length: 13 }, (_, i) =>
      episode(T + i * 60_000, T + i * 60_000 + 500, { duplicateOfId: i >= 10 ? 1 : null }),
    );
    const raw = evaluate(input({ labels, episodes }));
    expect(raw.hours[0]?.withinTolerance).toBe(false); // |13 - 10| = 3 > max(1, 2)
    const deduped = evaluate(input({ labels, episodes, dedupe: true }));
    expect(deduped.hours[0]?.withinTolerance).toBe(true);
    expect(deduped.totals.precision).toBe(1);
  });

  it("splits hours on UTC boundaries and reports the incomplete spans", () => {
    const res = evaluate(
      input({
        spans: [{ cameraId: "c1", startMs: T + H / 2, endMs: T + 3 * H }],
        episodes: [episode(T + H + 100, null)],
        incompleteSpans: 2,
      }),
    );
    expect(res.hours.map((h) => [h.hourStartMs - T, h.coveredMs])).toEqual([
      [0, H / 2],
      [H, H],
      [2 * H, H],
    ]);
    expect(res.hours[1]?.detectedEpisodes).toBe(1);
    expect(res.incompleteSpans).toBe(2);
  });
});
