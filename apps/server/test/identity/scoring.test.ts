import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVAL_TARGET,
  type EvalItem,
  embeddingBucket,
  evaluate,
} from "../../src/identity/scoring.js";

const item = (
  truth: EvalItem["truth"],
  predicted: EvalItem["predicted"],
  embeddings = 3,
  lighting: string | null = "day",
): EvalItem => ({ truth, predicted, embeddings, lighting });

describe("embeddingBucket", () => {
  it("buckets by count", () => {
    expect([0, 1, 2, 4, 5, 99, -1].map(embeddingBucket)).toEqual([
      "0",
      "1",
      "2-4",
      "2-4",
      "5+",
      "5+",
      "0",
    ]);
  });
});

describe("evaluate", () => {
  it("handles no items", () => {
    const e = evaluate([]);
    expect(e.n).toBe(0);
    expect(e.accuracy).toBeNull();
    expect(e.coverage).toBeNull();
    expect(e.accuracyOnIdentified).toBeNull();
    expect(e.pass).toBe(false);
    expect(e.target).toBe(DEFAULT_EVAL_TARGET);
    expect(e.byEmbeddings["0"].accuracy).toBeNull();
  });

  it("counts unknown as wrong in the headline accuracy and reports coverage", () => {
    const e = evaluate([
      item("dog:1", "dog:1"),
      item("dog:1", "dog:1"),
      item("dog:2", "dog:2"),
      item("dog:2", "unknown"),
      item("not_ours", "dog:1"),
    ]);
    expect(e.n).toBe(5);
    expect(e.correct).toBe(3);
    expect(e.accuracy).toBeCloseTo(0.6);
    expect(e.identified).toBe(4);
    expect(e.coverage).toBeCloseTo(0.8);
    expect(e.accuracyOnIdentified).toBeCloseTo(0.75);
    expect(e.pass).toBe(false);
  });

  it("passes at exactly the target and honours a custom target", () => {
    const items = [
      ...Array.from({ length: 9 }, () => item("dog:1", "dog:1")),
      item("dog:1", "unknown"),
    ];
    expect(evaluate(items).accuracy).toBe(0.9);
    expect(evaluate(items).pass).toBe(true);
    expect(evaluate(items, 0.95).pass).toBe(false);
    expect(evaluate(items.slice(0, 9)).pass).toBe(true);
  });

  it("builds per-class precision and recall and a confusion matrix", () => {
    const e = evaluate([
      item("dog:1", "dog:1"),
      item("dog:1", "dog:1"),
      item("dog:1", "dog:2"),
      item("dog:2", "dog:2"),
      item("dog:2", "unknown"),
      item("not_ours", "unknown"),
    ]);
    expect(e.perClass["dog:1"]).toEqual({
      support: 3,
      predicted: 2,
      truePositives: 2,
      precision: 1,
      recall: 2 / 3,
    });
    expect(e.perClass["dog:2"]).toMatchObject({ support: 2, predicted: 2, truePositives: 1 });
    expect(e.perClass["dog:2"]?.precision).toBe(0.5);
    expect(e.perClass["dog:2"]?.recall).toBe(0.5);
    // not_ours was never predicted: precision undefined, recall 0.
    expect(e.perClass["not_ours"]).toMatchObject({
      support: 1,
      predicted: 0,
      precision: null,
      recall: 0,
    });
    expect(e.confusion["dog:1"]).toEqual({ "dog:1": 2, "dog:2": 1 });
    expect(e.confusion["dog:2"]).toEqual({ "dog:2": 1, unknown: 1 });
    expect(e.confusion["not_ours"]).toEqual({ unknown: 1 });
  });

  it("includes classes that only ever appear as predictions", () => {
    const e = evaluate([item("dog:1", "dog:3")]);
    expect(e.perClass["dog:3"]).toMatchObject({
      support: 0,
      predicted: 1,
      precision: 0,
      recall: null,
    });
  });

  it("groups by lighting and by embedding count bucket", () => {
    const e = evaluate([
      item("dog:1", "dog:1", 0, "day"),
      item("dog:1", "unknown", 0, "day"),
      item("dog:1", "dog:1", 1, "ir"),
      item("dog:1", "dog:1", 3, "ir"),
      item("dog:1", "dog:2", 7, null),
    ]);
    expect(Object.keys(e.byLighting)).toEqual(["day", "ir", "none"]);
    expect(e.byLighting["day"]).toEqual({ n: 2, correct: 1, accuracy: 0.5, coverage: 0.5 });
    expect(e.byLighting["ir"]?.accuracy).toBe(1);
    expect(e.byLighting["none"]).toMatchObject({ n: 1, correct: 0, coverage: 1 });
    expect(e.byEmbeddings["0"].n).toBe(2);
    expect(e.byEmbeddings["1"].n).toBe(1);
    expect(e.byEmbeddings["2-4"].n).toBe(1);
    expect(e.byEmbeddings["5+"]).toMatchObject({ n: 1, correct: 0 });
  });
});
