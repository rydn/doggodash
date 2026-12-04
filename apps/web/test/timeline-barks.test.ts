// Bark lane math (timeline-bark-math.ts) and the labelling page's pure logic (label-math.ts).
import { AUDIO_LABEL_MAX_MS, BARK_PLAY_PREROLL_MS } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import {
  adjacentEpisode,
  coversHour,
  episodeLabelBody,
  episodesIn,
  hourSpan,
  LABEL_KEYS,
  markAt,
  parseLabelSearch,
  rangeAt,
  shiftHour,
  spanForHour,
  waveformColumns,
} from "../src/pages/audio-label/label-math.js";
import {
  audioOffSpans,
  audioOffStateAt,
  barkBlockAt,
  barkBlocks,
  barkKindsPresent,
  barkSeekMs,
} from "../src/pages/timeline/timeline-bark-math.js";
import {
  audioLabelFixture,
  episodeMarker,
  HOUR_END,
  HOUR_START,
  LABEL_DAY,
  labelSpanFixture,
  localAt,
  waveformFixture,
} from "./label-fixtures.js";

const VIEW = { startMs: 0, endMs: 1000 };

describe("barkBlocks", () => {
  it("draws episodes per kind, merges close ones, keeps 2 px and dims rejected ones", () => {
    const blocks = barkBlocks(
      [
        episodeMarker({ id: 1, startMs: 100, endMs: 110, kind: "bark" }),
        episodeMarker({ id: 2, startMs: 111, endMs: 150, kind: "bark", review: "rejected" }),
        episodeMarker({ id: 3, startMs: 500, endMs: 500, kind: "howl", review: "rejected" }),
        episodeMarker({ id: 4, startMs: 2000, endMs: 2100, kind: "bark" }),
      ],
      VIEW,
      1000,
      5000,
    );
    // howl first (drawn under bark), then the merged bark block.
    expect(blocks.map((b) => [b.kind, b.episodeIds, b.rejected])).toEqual([
      ["howl", [3], true],
      ["bark", [1, 2], false],
    ]);
    expect(blocks[0]?.width).toBe(2);
    expect(blocks[1]).toMatchObject({ x: 100, width: 50, startMs: 100, endMs: 150 });
  });

  it("runs open episodes to now and hit-tests the top-most kind", () => {
    const blocks = barkBlocks(
      [
        episodeMarker({ id: 1, startMs: 400, endMs: null, kind: "bark" }),
        episodeMarker({ id: 2, startMs: 300, endMs: 700, kind: "growl" }),
      ],
      VIEW,
      1000,
      600,
    );
    const bark = blocks.find((b) => b.kind === "bark");
    expect(bark).toMatchObject({ x: 400, width: 200, endMs: 600 });
    expect(barkBlockAt(blocks, 450)?.kind).toBe("bark");
    expect(barkBlockAt(blocks, 650)?.kind).toBe("growl");
    expect(barkBlockAt(blocks, 703)?.kind).toBe("growl");
    expect(barkBlockAt(blocks, 800)).toBeNull();
    expect(barkBlocks([], VIEW, 0, 0)).toEqual([]);
  });

  it("seeks a few seconds before the start, inside the bounds", () => {
    const bounds = { startMs: 10_000, endMs: 100_000 };
    expect(barkSeekMs(50_000, bounds)).toBe(50_000 - BARK_PLAY_PREROLL_MS);
    expect(barkSeekMs(11_000, bounds)).toBe(10_000);
  });

  it("lists the kinds present in BARK_KINDS order", () => {
    expect(
      barkKindsPresent([episodeMarker({ kind: "growl" }), episodeMarker({ kind: "bark" })]),
    ).toEqual(["bark", "growl"]);
  });
});

describe("audioOffSpans", () => {
  it("hatches every state but listening, and uncovered time, up to now", () => {
    const spans = audioOffSpans(
      [
        { startMs: 100, endMs: 300, state: "listening" },
        { startMs: 300, endMs: 400, state: "paused_talk" },
        { startMs: 500, endMs: 600, state: "listening" },
      ],
      VIEW,
      900,
      0,
    );
    expect(spans).toEqual([
      { startMs: 0, endMs: 100, state: "unknown" },
      { startMs: 300, endMs: 400, state: "paused_talk" },
      { startMs: 400, endMs: 500, state: "unknown" },
      { startMs: 600, endMs: 900, state: "unknown" },
    ]);
    expect(audioOffStateAt(spans, 350)).toBe("paused_talk");
    expect(audioOffStateAt(spans, 200)).toBeNull();
  });

  it("counts the newest listening row up to now within the grace", () => {
    const spans = audioOffSpans([{ startMs: 0, endMs: 800, state: "listening" }], VIEW, 900, 200);
    expect(spans).toEqual([]);
    expect(audioOffSpans([], VIEW, -1)).toEqual([]);
  });
});

describe("label-math", () => {
  it("parses the URL search and drops bad values", () => {
    expect(parseLabelSearch({ camera: "fake-1", day: "2026-12-03", hour: "7" })).toEqual({
      camera: "fake-1",
      day: "2026-12-03",
      hour: 7,
    });
    expect(parseLabelSearch({ camera: "../x", day: "3 Dec", hour: "24" })).toEqual({});
    expect(parseLabelSearch({ hour: 0 })).toEqual({ hour: 0 });
  });

  it("maps a local day and hour to a span and steps over midnight", () => {
    expect(hourSpan(LABEL_DAY, 12)).toEqual({ startMs: HOUR_START, endMs: HOUR_END });
    expect(shiftHour(LABEL_DAY, 23, 1)).toEqual({ day: "2026-12-04", hour: 0 });
    expect(shiftHour(LABEL_DAY, 0, -1)).toEqual({ day: "2026-12-02", hour: 23 });
  });

  it("creates a 1 s manual bark, and extends one the playhead is inside", () => {
    const t = localAt(12, 30);
    expect(markAt([], "fake-1", t, "bark")).toEqual({
      kind: "create",
      body: { cameraId: "fake-1", startMs: t, endMs: t + 1000, label: "bark", barkCount: 1 },
    });
    expect(markAt([], "fake-1", t, "howl")).toEqual({
      kind: "create",
      body: { cameraId: "fake-1", startMs: t, endMs: t + 1000, label: "howl" },
    });

    const label = audioLabelFixture({ id: 9, startMs: t - 500, endMs: t + 500, barkCount: 2 });
    expect(markAt([label], "fake-1", t, "bark")).toEqual({
      kind: "extend",
      labelId: 9,
      patch: { endMs: t + 1000, barkCount: 3 },
    });
    // Another kind, an episode label or another camera never extends.
    expect(markAt([label], "fake-1", t, "whine").kind).toBe("create");
    expect(markAt([{ ...label, source: "episode" }], "fake-1", t, "bark").kind).toBe("create");
    expect(markAt([label], "fake-2", t, "bark").kind).toBe("create");
  });

  it("keeps an extended label at most AUDIO_LABEL_MAX_MS long", () => {
    const start = localAt(12, 0);
    const long = audioLabelFixture({ startMs: start, endMs: start + AUDIO_LABEL_MAX_MS });
    const action = markAt([long], "fake-1", start + AUDIO_LABEL_MAX_MS, "bark");
    expect(action).toMatchObject({ kind: "extend", patch: { endMs: start + AUDIO_LABEL_MAX_MS } });
  });

  it("steps through episodes from the selection or the playhead", () => {
    const eps = [
      episodeMarker({ id: 3, startMs: 300 }),
      episodeMarker({ id: 1, startMs: 100 }),
      episodeMarker({ id: 2, startMs: 100 }),
    ];
    expect(adjacentEpisode(eps, null, 1)?.id).toBe(1);
    expect(adjacentEpisode(eps, null, -1)).toBeNull();
    expect(adjacentEpisode(eps, { startMs: 100, id: 1 }, 1)?.id).toBe(2);
    expect(adjacentEpisode(eps, { startMs: 100, id: 2 }, -1)?.id).toBe(1);
    expect(adjacentEpisode(eps, { startMs: 150 }, 1)?.id).toBe(3);
    expect(adjacentEpisode(eps, { startMs: 150 }, -1)?.id).toBe(2);
    expect(adjacentEpisode(eps, { startMs: 300, id: 3 }, 1)).toBeNull();
  });

  it("labels an episode over its own times, capped at the label maximum", () => {
    expect(
      episodeLabelBody("fake-1", episodeMarker({ id: 4, startMs: 10, endMs: 50 }), "not_dog", 0),
    ).toEqual({ cameraId: "fake-1", episodeId: 4, startMs: 10, endMs: 50, label: "not_dog" });
    const long = episodeLabelBody("fake-1", { id: 4, startMs: 0, endMs: 3_600_000 }, "bark", 0);
    expect(long.endMs).toBe(AUDIO_LABEL_MAX_MS);
    expect(LABEL_KEYS).toEqual([
      "bark",
      "howl",
      "whine",
      "growl",
      "not_dog",
      "other_dog",
      "unsure",
    ]);
  });

  it("finds the hour's episodes, its span and the item under a time", () => {
    const hour = { startMs: HOUR_START, endMs: HOUR_END };
    const inside = episodeMarker({ id: 1 });
    const before = episodeMarker({ id: 2, startMs: HOUR_START - 10_000, endMs: HOUR_START - 1 });
    const open = episodeMarker({ id: 3, startMs: HOUR_END - 1000, endMs: null });
    expect(episodesIn([open, before, inside], hour, HOUR_END).map((e) => e.id)).toEqual([1, 3]);

    const span = labelSpanFixture();
    expect(spanForHour([span], "fake-1", hour)).toBe(span);
    expect(spanForHour([span], "fake-2", hour)).toBeNull();
    expect(coversHour(span, hour)).toBe(true);
    expect(coversHour({ ...span, endMs: HOUR_END - 1 }, hour)).toBe(false);

    const items = [
      { id: 1, startMs: 100, endMs: 200 },
      { id: 2, startMs: 300, endMs: null },
    ];
    expect(rangeAt(items, 150, 0, 0)?.id).toBe(1);
    expect(rangeAt(items, 205, 10, 0)?.id).toBe(1);
    expect(rangeAt(items, 350, 0, 400)?.id).toBe(2);
    expect(rangeAt(items, 250, 10, 0)).toBeNull();
  });

  it("reduces the waveform to one peak per pixel column", () => {
    const waveform = waveformFixture({ firstMs: 0, bucketMs: 100, peaks: [0, 10, 200, -1, 40] });
    expect(waveformColumns(waveform, { startMs: 0, endMs: 500 }, 5)).toEqual([0, 10, 200, -1, 40]);
    expect(waveformColumns(waveform, { startMs: 0, endMs: 600 }, 3)).toEqual([10, 200, 40]);
    expect(waveformColumns(waveform, { startMs: 400, endMs: 600 }, 2)).toEqual([40, null]);
    expect(waveformColumns(waveform, { startMs: 0, endMs: 500 }, 0)).toEqual([]);
  });
});
