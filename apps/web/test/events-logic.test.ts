import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { applyServerEvent } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import {
  isFiltered,
  minDurationLabel,
  parseEventsSearch,
  patchEventsSearch,
  trackFilterQuery,
  zoneOptions,
} from "../src/pages/events/filters.js";
import { flattenPages } from "../src/pages/events/index.js";
import { trackDurationMs } from "../src/pages/events/labels.js";
import { localDayBounds } from "../src/pages/timeline/timeline-math.js";
import { EVENT_T0, trackFixture, zoneFixture } from "./events-fixtures.js";

describe("parseEventsSearch", () => {
  it("keeps valid filters", () => {
    expect(
      parseEventsSearch({
        camera: "fake-1",
        class: "dog",
        from: "2026-12-01",
        to: "2026-12-03",
        zone: 3,
        minDuration: 30,
        track: 7,
      }),
    ).toEqual({
      camera: "fake-1",
      class: "dog",
      from: "2026-12-01",
      to: "2026-12-03",
      zone: 3,
      minDuration: 30,
      track: 7,
    });
  });

  it("drops invalid values instead of failing", () => {
    expect(
      parseEventsSearch({
        camera: "Not A Camera",
        class: "horse",
        from: "2026-02-30",
        to: "yesterday",
        minDuration: "abc",
        track: 0,
        other: "x",
      }),
    ).toEqual({});
    expect(parseEventsSearch({ camera: 123, zone: "4", minDuration: "5" })).toEqual({
      minDuration: 5,
    });
  });

  it("keeps a zone only together with its camera", () => {
    expect(parseEventsSearch({ zone: 3 })).toEqual({});
    expect(parseEventsSearch({ camera: "fake-1", zone: "3" })).toEqual({
      camera: "fake-1",
      zone: 3,
    });
  });
});

describe("patchEventsSearch", () => {
  const base = { camera: "fake-1", zone: 3, class: "dog" as const, track: 9 };

  it("clears the zone when the camera changes and closes the drawer", () => {
    expect(patchEventsSearch(base, { camera: "fake-2" })).toEqual({
      camera: "fake-2",
      class: "dog",
    });
    expect(patchEventsSearch(base, { camera: undefined })).toEqual({ class: "dog" });
  });

  it("keeps the filters when opening or closing a track", () => {
    expect(patchEventsSearch(base, { track: 10 })).toEqual({ ...base, track: 10 });
    expect(patchEventsSearch(base, { track: undefined })).toEqual({
      camera: "fake-1",
      zone: 3,
      class: "dog",
    });
  });

  it("clears a filter with undefined", () => {
    expect(patchEventsSearch(base, { class: undefined, zone: undefined })).toEqual({
      camera: "fake-1",
    });
  });
});

describe("trackFilterQuery", () => {
  it("turns local days into an inclusive [from, to) range", () => {
    const result = trackFilterQuery({
      camera: "fake-1",
      class: "cat",
      from: "2026-12-01",
      to: "2026-12-03",
      zone: 3,
      minDuration: 30,
    });
    expect(result).toEqual({
      ok: true,
      query: {
        cameraId: "fake-1",
        class: "cat",
        from: localDayBounds("2026-12-01").startMs,
        to: localDayBounds("2026-12-03").endMs,
        zoneId: 3,
        minDurationMs: 30_000,
      },
    });
  });

  it("allows a single day and no filters at all", () => {
    const day = trackFilterQuery({ from: "2026-12-03", to: "2026-12-03" });
    const { startMs, endMs } = localDayBounds("2026-12-03");
    expect(day.ok && day.query).toEqual({ from: startMs, to: endMs });
    expect(trackFilterQuery({ track: 4 })).toEqual({ ok: true, query: {} });
  });

  it("refuses an end before the start", () => {
    const result = trackFilterQuery({ from: "2026-12-03", to: "2026-12-01" });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/before the start/);
  });
});

describe("zoneOptions", () => {
  it("lists include zones by name and tells duplicates apart", () => {
    const zones = [
      zoneFixture({ id: 5, name: "Path" }),
      zoneFixture({ id: 3, name: "Lawn" }),
      zoneFixture({ id: 4, name: "Lawn", presetId: 2 }),
      zoneFixture({ id: 6, name: "Street", kind: "exclude" }),
    ];
    expect(zoneOptions(zones)).toEqual([
      { id: 3, label: "Lawn (#3)" },
      { id: 4, label: "Lawn (#4)" },
      { id: 5, label: "Path" },
    ]);
  });
});

describe("labels", () => {
  it("formats minimum durations", () => {
    expect(minDurationLabel(0)).toBe("Any length");
    expect(minDurationLabel(5)).toBe("5 s or longer");
    expect(minDurationLabel(300)).toBe("5 min or longer");
  });

  it("measures open tracks to their last sighting", () => {
    expect(trackDurationMs(trackFixture())).toBe(90_000);
    expect(
      trackDurationMs(trackFixture({ endMs: null, endReason: null, lastSeenMs: EVENT_T0 + 5_000 })),
    ).toBe(5_000);
  });
});

describe("flattenPages", () => {
  it("joins pages in order and drops repeated tracks", () => {
    const a = trackFixture({ id: 3 });
    const b = trackFixture({ id: 2 });
    const c = trackFixture({ id: 1 });
    expect(flattenPages([{ tracks: [a, b] }, { tracks: [b, c] }]).map((t) => t.id)).toEqual([
      3, 2, 1,
    ]);
  });
});

describe("applyServerEvent (analytics)", () => {
  function clientWith(keys: readonly (readonly unknown[])[]): QueryClient {
    const client = new QueryClient();
    for (const key of keys) client.setQueryData(key, {});
    return client;
  }
  const invalidated = (client: QueryClient, key: readonly unknown[]) =>
    client.getQueryState(key)?.isInvalidated ?? false;

  const markers1 = [...queryKeys.analytics.markers("fake-1"), 1, 2];
  const markers2 = [...queryKeys.analytics.markers("fake-2"), 1, 2];
  const list = queryKeys.analytics.trackList({ cameraId: "fake-2" });
  const detail = queryKeys.analytics.track(7);
  const status = queryKeys.analytics.status();
  const zones = queryKeys.analytics.zones("fake-1");

  it("refreshes the camera's markers and every event list on track start and end", () => {
    for (const type of ["track.started", "track.updated", "track.ended"] as const) {
      const client = clientWith([markers1, markers2, list, detail, status, zones]);
      applyServerEvent(
        client,
        type === "track.started"
          ? { type, cameraId: "fake-1", trackId: 7, class: "dog", startMs: EVENT_T0 }
          : type === "track.updated"
            ? { type, cameraId: "fake-1", trackId: 7, class: "dog" }
            : { type, cameraId: "fake-1", trackId: 7 },
      );
      expect(invalidated(client, markers1)).toBe(true);
      expect(invalidated(client, markers2)).toBe(false);
      expect(invalidated(client, list)).toBe(true);
      expect(invalidated(client, detail)).toBe(true);
      expect(invalidated(client, status)).toBe(false);
      expect(invalidated(client, zones)).toBe(false);
    }
  });

  it("refreshes lists and details when a thumbnail is ready", () => {
    const client = clientWith([markers1, list, detail]);
    applyServerEvent(client, { type: "track.thumbnail", trackId: 7 });
    expect(invalidated(client, list)).toBe(true);
    expect(invalidated(client, detail)).toBe(true);
    expect(invalidated(client, markers1)).toBe(false);
  });

  it("refreshes the analytics status", () => {
    const client = clientWith([status, list]);
    applyServerEvent(client, { type: "analytics.status", state: "running", detail: null });
    expect(invalidated(client, status)).toBe(true);
    expect(invalidated(client, list)).toBe(false);
  });
});

describe("identity filter and blind drawer", () => {
  it("parses the dog filter and keeps blind only with a track", () => {
    expect(parseEventsSearch({ dog: 3 })).toEqual({ dog: 3 });
    expect(parseEventsSearch({ dog: "3" })).toEqual({ dog: 3 });
    expect(parseEventsSearch({ dog: "not_ours" })).toEqual({ dog: "not_ours" });
    expect(parseEventsSearch({ dog: "unknown" })).toEqual({ dog: "unknown" });
    expect(parseEventsSearch({ dog: "rex" })).toEqual({});
    expect(parseEventsSearch({ dog: 0 })).toEqual({});
    expect(parseEventsSearch({ track: 4, blind: true })).toEqual({ track: 4, blind: true });
    expect(parseEventsSearch({ blind: true })).toEqual({});
  });

  it("maps the dog filter to dogId or the effective identity", () => {
    expect(trackFilterQuery({ dog: 3 })).toEqual({ ok: true, query: { dogId: 3 } });
    expect(trackFilterQuery({ dog: "not_ours" })).toEqual({
      ok: true,
      query: { identity: "not_ours" },
    });
    expect(trackFilterQuery({ dog: "unknown" })).toEqual({
      ok: true,
      query: { identity: "unknown" },
    });
  });

  it("counts the dog filter as a filter and closes blind with the drawer", () => {
    expect(isFiltered({ dog: 2 }, "tracks")).toBe(true);
    expect(patchEventsSearch({ track: 4, blind: true }, { track: undefined })).toEqual({});
    expect(patchEventsSearch({ track: 4, blind: true }, { track: 5 })).toEqual({ track: 5 });
    expect(patchEventsSearch({ dog: 2 }, { class: "dog" })).toEqual({ dog: 2, class: "dog" });
  });
});
