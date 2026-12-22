// Recording activity in the web app (summaries design S5): the timeline's tier band math, the
// footage lifetime wording of the drawers, the "This hour" sheet, the moment card's blind rule
// and the storage page's recording activity card, against fixtures parsed with the shared
// schemas (the server side is built separately).
import {
  type RecordingActivity,
  type RecordingActivityDays,
  type RecordingBucket,
  recordingActivityDaysSchema,
  recordingActivitySchema,
  recordingBucketSchema,
  type WindowSummary,
  windowSummarySchema,
} from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FootageLine, footageSpan } from "../src/components/summaries/FootageLine.js";
import {
  activitySentence,
  activityTotals,
  lastDayKeys,
  RecordingActivityCard,
  recordingDayGrid,
} from "../src/pages/storage/RecordingActivityCard.js";
import { HourSheet } from "../src/pages/timeline/HourSheet.js";
import { MomentCard } from "../src/pages/timeline/MomentCard.js";
import {
  dogKeyLabel,
  earliestKept,
  footageLineText,
  hourOf,
  keptLine,
  recordingBands,
  recordingFactsLine,
  shiftHour,
} from "../src/pages/timeline/timeline-recording-math.js";
import { fetchStub } from "./fixtures.js";
import { routerHarness } from "./router-harness.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A local noon, so hour and day math stays inside one local day. */
const T0 = new Date(2026, 11, 7, 12, 0, 0).getTime();
const NOW = new Date(2026, 11, 7, 18, 0, 0).getTime();

beforeAll(() => {
  window.scrollTo = () => undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function bucket(overrides: Partial<RecordingBucket> = {}): RecordingBucket {
  return recordingBucketSchema.parse({
    startMs: T0,
    endMs: T0 + 5 * MIN,
    segmentId: null,
    summarised: true,
    tier: "motion",
    recordedMs: 5 * MIN,
    analysedMs: 5 * MIN,
    motionMs: MIN,
    dogMs: 0,
    personMs: 0,
    otherMs: 0,
    movingMs: 0,
    barkMs: 0,
    keptUntilMs: T0 + 30 * DAY,
    keptBy: "mode",
    ...overrides,
  });
}

function activity(
  buckets: RecordingBucket[],
  overrides: Partial<RecordingActivity> = {},
): RecordingActivity {
  return recordingActivitySchema.parse({
    cameraId: "fake-1",
    step: "segment",
    profile: { continuousDays: 3, mode: "motion", modeDays: 30 },
    guardTier: null,
    buckets,
    ...overrides,
  });
}

function windowFixture(overrides: Partial<WindowSummary> = {}): WindowSummary {
  return windowSummarySchema.parse({
    fromMs: T0,
    toMs: T0 + HOUR,
    cameraId: "fake-1",
    recording: {
      recordedMs: 52 * MIN,
      analysedMs: 41 * MIN,
      motionMs: 6 * MIN,
      activeMs: 3 * MIN,
      quietMs: 30 * MIN,
      unsummarisedMs: 0,
      tierMs: { quiet: 30 * MIN, motion: 19 * MIN, active: MIN, dog: 2 * MIN, pinned: 0 },
    },
    dogs: [
      { dogKey: 1, visibleMs: 4 * MIN, firstMs: T0 + 5 * MIN, lastMs: T0 + 20 * MIN },
      { dogKey: -2, visibleMs: 2 * MIN, firstMs: T0 + 30 * MIN, lastMs: T0 + 33 * MIN },
    ],
    people: { visibleMs: 0, tracks: 0 },
    otherAnimals: { visibleMs: 0 },
    barks: {
      episodes: 2,
      totalMs: 20_000,
      longest: [
        {
          episodeId: 41,
          cameraId: "fake-1",
          startMs: T0 + 10 * MIN,
          durationMs: 12_000,
          kind: "bark",
        },
      ],
    },
    behaviours: [
      { dogId: 1, kind: "digging", count: 1, totalMs: 40_000, firstStartMs: T0 + 6 * MIN },
    ],
    captions: [
      {
        id: 9,
        text: "Dog A digs by the fence.",
        model: "local-vlm",
        provider: "local",
        createdMs: T0 + 40 * MIN,
        subjectKind: "track",
        subjectId: 77,
        cameraId: "fake-1",
        startMs: T0 + 6 * MIN,
        endMs: T0 + 7 * MIN,
        promptVersion: 3,
        topBehaviour: "digging",
      },
    ],
    captionCount: 1,
    ...overrides,
  });
}

const DOGS = [
  { id: 1, name: "Dog A", color: "#aa3300", sortOrder: 0, archived: false, createdMs: 0 },
  { id: 2, name: "Dog B", color: "#0033aa", sortOrder: 1, archived: false, createdMs: 0 },
];

function renderWith(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { element } = routerHarness(node);
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

/** Pins Date (only) to the fixtures' day, so "kept until" does not turn into "due" as days pass. */
function pinClock(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 + HOUR);
}
afterEach(() => {
  vi.useRealTimers();
});

describe("tier band math", () => {
  const view = { startMs: T0, endMs: T0 + HOUR };

  it("maps buckets to x ranges, clips to the view and merges touching pieces of one tier", () => {
    const bands = recordingBands(
      [
        bucket({ startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, tier: "quiet" }),
        bucket({ startMs: T0 + 5 * MIN, endMs: T0 + 10 * MIN, tier: "quiet" }),
        bucket({ startMs: T0 + 10 * MIN, endMs: T0 + 15 * MIN, tier: "dog" }),
        bucket({ startMs: T0 + 15 * MIN, endMs: T0 + 20 * MIN, tier: "dog", summarised: false }),
        bucket({ startMs: T0 + 2 * HOUR, endMs: T0 + 3 * HOUR }),
      ],
      view,
      600,
    );
    expect(bands.map((b) => [b.tier, b.summarised, b.x, b.width])).toEqual([
      ["quiet", true, 0, 100],
      ["dog", true, 100, 50],
      ["dog", false, 150, 50],
    ]);
  });

  it("keeps a short segment at least one pixel wide and draws nothing without width", () => {
    const [band] = recordingBands([bucket({ endMs: T0 + 1000 })], view, 600);
    expect(band?.width).toBe(1);
    expect(recordingBands([bucket()], view, 0)).toEqual([]);
  });

  it("steps local clock hours", () => {
    const hour = hourOf(T0 + 25 * MIN);
    expect(hour).toEqual({ startMs: T0, endMs: T0 + HOUR });
    expect(shiftHour(hour, -1)).toEqual({ startMs: T0 - HOUR, endMs: T0 });
    expect(shiftHour(hour, 1).startMs).toBe(T0 + HOUR);
  });
});

describe("footage lifetime", () => {
  it("takes the earliest end of life of the buckets, pinned without an end last", () => {
    expect(earliestKept([])).toBeNull();
    expect(
      earliestKept([
        bucket({ keptUntilMs: null, keptBy: "pinned" }),
        bucket({ keptUntilMs: T0 + 40 * DAY, keptBy: "dog" }),
        bucket({ keptUntilMs: T0 + 10 * DAY, keptBy: "mode" }),
      ]),
    ).toEqual({ keptUntilMs: T0 + 10 * DAY, keptBy: "mode" });
    expect(earliestKept([bucket({ keptUntilMs: null, keptBy: "pinned" })])).toEqual({
      keptUntilMs: null,
      keptBy: "pinned",
    });
  });

  it("words the drawers' line: kept until, deleted, pinned and the disk-low warning", () => {
    const keptUntil = new Date(2027, 0, 12, 9, 0).getTime();
    expect(
      footageLineText(activity([bucket({ keptUntilMs: keptUntil, keptBy: "dog" })]), NOW),
    ).toEqual({ text: "Footage kept until 12 Jan 2027 (dog footage)", guardWarning: null });
    expect(footageLineText(activity([]), NOW).text).toBe("Footage deleted");
    expect(
      footageLineText(activity([bucket({ keptUntilMs: null, keptBy: "pinned" })]), NOW).text,
    ).toBe("Footage kept until the label is removed (pinned)");
    expect(footageLineText(activity([bucket()], { guardTier: "motion" }), NOW).guardWarning).toBe(
      "may go sooner: disk is low",
    );
    expect(keptLine([bucket({ keptUntilMs: NOW - 1 })], NOW)).toBe(
      "Due for deletion (retention mode)",
    );
  });

  it("asks about at least one second and at most the endpoint's span", () => {
    expect(footageSpan(T0, null)).toEqual({ startMs: T0, endMs: T0 + 1000 });
    expect(footageSpan(T0, T0 + 30_000)).toEqual({ startMs: T0, endMs: T0 + 30_000 });
    expect(footageSpan(T0, T0 + 5 * DAY).endMs).toBe(T0 + 48 * HOUR);
  });

  it("FootageLine asks the recording endpoint per segment over the event", async () => {
    pinClock();
    const stub = fetchStub({
      "GET /api/summaries/cameras/fake-1/recording": {
        body: activity([bucket({ keptUntilMs: T0 + 3 * DAY, keptBy: "dog" })], {
          guardTier: "quiet",
        }),
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderWith(<FootageLine cameraId="fake-1" startMs={T0} endMs={T0 + 20_000} />);
    expect(await screen.findByText(/Footage kept until .* \(dog footage\)/)).toBeTruthy();
    expect(screen.getByText(/may go sooner: disk is low/)).toBeTruthy();
    const url = new URL(stub.calls[0]?.url ?? "", "http://x");
    expect(url.searchParams.get("step")).toBe("segment");
    expect(url.searchParams.get("from")).toBe(String(T0));
    expect(url.searchParams.get("to")).toBe(String(T0 + 20_000));
  });

  it("FootageLine says the footage is deleted when no segment is left", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({ "GET /api/summaries/cameras/fake-1/recording": { body: activity([]) } }).fetch,
    );
    renderWith(<FootageLine cameraId="fake-1" startMs={T0} endMs={null} />);
    expect(await screen.findByText("Footage deleted.")).toBeTruthy();
  });
});

describe("window summary wording", () => {
  it("states the recording facts in one line", () => {
    expect(recordingFactsLine(windowFixture().recording)).toBe(
      "52 min recorded, 41 min analysed, movement 6 min, active 3 min",
    );
  });

  it("never names a held-out dog", () => {
    expect(dogKeyLabel(-2, DOGS)).toBe("A dog (blind review)");
    expect(dogKeyLabel(-1, DOGS)).toBe("A dog (not identified)");
    expect(dogKeyLabel(2, DOGS)).toBe("Dog B");
  });

  it("the hour sheet shows facts, dogs, barks with drawer links, behaviours and captions", async () => {
    pinClock();
    const stub = fetchStub({
      "GET /api/summaries/window": { body: windowFixture() },
      "GET /api/summaries/cameras/fake-1/recording": {
        body: activity([bucket({ keptUntilMs: T0 + 3 * DAY, keptBy: "dog" })], { step: "1h" }),
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderWith(
      <HourSheet
        cameraId="fake-1"
        hour={{ startMs: T0, endMs: T0 + HOUR }}
        dogs={DOGS}
        onClose={() => undefined}
      />,
    );
    const sheet = await screen.findByRole("dialog");
    expect(
      await within(sheet).findByText(
        "52 min recorded, 41 min analysed, movement 6 min, active 3 min.",
      ),
    ).toBeTruthy();
    expect(within(sheet).getByText(/Dog A: 4 min in view/)).toBeTruthy();
    expect(within(sheet).getByText(/A dog \(blind review\): 2 min in view/)).toBeTruthy();
    const bark = within(sheet).getByRole("link", { name: /Bark at .*12 s/ });
    expect(bark.getAttribute("href")).toBe("/events?tab=barks&episode=41");
    expect(within(sheet).getByText(/Digging, Dog A: 1 time/)).toBeTruthy();
    expect(within(sheet).getByText("Dog A digs by the fence.")).toBeTruthy();
    // Who wrote the caption: the same provider label as every other caption surface.
    expect(within(sheet).getByText("(Local · local-vlm, prompt v3)")).toBeTruthy();
    expect(within(sheet).getByText("Automatic captions can be wrong.")).toBeTruthy();
    expect(await within(sheet).findByText(/Kept until .* \(dog footage\)\./)).toBeTruthy();

    const windowCall = stub.calls.find((c) => c.url.startsWith("/api/summaries/window"));
    const q = new URL(windowCall?.url ?? "", "http://x").searchParams;
    expect([q.get("from"), q.get("to"), q.get("cameraId")]).toEqual([
      String(T0),
      String(T0 + HOUR),
      "fake-1",
    ]);

    fireEvent.click(within(sheet).getByRole("button", { name: "Previous hour" }));
    await waitFor(() =>
      expect(stub.calls.some((c) => c.url.includes(`from=${T0 - HOUR}&`))).toBe(true),
    );
  });

  it("shows barks even when the hour has no dogs or captions", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/summaries/window": {
          body: windowFixture({ dogs: [], captions: [], captionCount: 0, behaviours: [] }),
        },
      }).fetch,
    );
    renderWith(
      <HourSheet
        cameraId="fake-1"
        hour={{ startMs: T0, endMs: T0 + HOUR }}
        dogs={DOGS}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText("No dogs seen.")).toBeTruthy();
    expect(screen.getByText(/2 episodes/)).toBeTruthy();
    expect(screen.queryByText("Auto captions")).toBeNull();
  });
});

describe("moment card", () => {
  const moment = {
    kind: "track" as const,
    id: 77,
    cameraId: "fake-1",
    startMs: T0,
    endMs: T0 + MIN,
    label: "Dog",
    more: 1,
  };

  it("hides the caption of a track in a held-out span and never fetches it", async () => {
    const stub = fetchStub({
      "GET /api/identity/spans": {
        body: [
          {
            id: 1,
            cameraId: null,
            startMs: T0 - HOUR,
            endMs: T0 + HOUR,
            complete: false,
            heldOut: true,
            note: null,
            createdMs: 0,
            updatedMs: 0,
            counts: { tracks: 0, labelled: 0, cropLabels: 0 },
          },
        ],
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderWith(<MomentCard moment={moment} onClose={() => undefined} />);
    expect(await screen.findByText(/Hidden: this is in a held-out span/)).toBeTruthy();
    expect(screen.getByText(/Dog at .* \(\+1 more\)/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in events" }).getAttribute("href")).toBe(
      "/events?track=77",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(stub.calls.some((c) => c.url.startsWith("/api/captions"))).toBe(false);
  });

  it("stays blind while the spans fail to load", async () => {
    const stub = fetchStub({});
    vi.stubGlobal("fetch", stub.fetch);
    renderWith(
      <MomentCard
        moment={{ ...moment, kind: "bark", id: 41, label: "Bark", more: 0 }}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText(/Hidden: this is in a held-out span/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in events" }).getAttribute("href")).toBe(
      "/events?tab=barks&episode=41",
    );
    expect(stub.calls.some((c) => c.url.startsWith("/api/captions"))).toBe(false);
  });

  it("shows the caption outside held-out spans", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/identity/spans": { body: [] },
        "GET /api/captions": {
          body: {
            caption: {
              id: 9,
              text: "Dog A digs by the fence.",
              model: "local-vlm",
              provider: "local",
              createdMs: T0,
              subjectKind: "track",
              subjectId: 77,
              cameraId: "fake-1",
              startMs: T0,
              endMs: T0 + MIN,
              behaviours: {
                eating: 0,
                digging: 0.9,
                toileting: 0,
                drinking: 0,
                playing: 0,
                sleeping: 0,
              },
              dogsVisible: 1,
              modelSha256: "0".repeat(64),
              promptVersion: 3,
              latencyMs: 1000,
            },
            job: null,
          },
        },
      }).fetch,
    );
    renderWith(<MomentCard moment={moment} onClose={() => undefined} />);
    expect(await screen.findByText("Dog A digs by the fence.")).toBeTruthy();
  });
});

describe("recording activity card", () => {
  function daysFixture(): RecordingActivityDays {
    const tierMs = (q: number, m: number, a: number, d: number) => ({
      quiet: q * HOUR,
      motion: m * HOUR,
      active: a * HOUR,
      dog: d * HOUR,
      pinned: 0,
    });
    const day = (dayKey: string, cameraId: string, t: ReturnType<typeof tierMs>) => ({
      day: dayKey,
      cameraId,
      recordedMs: t.quiet + t.motion + t.active + t.dog,
      analysedMs: 0,
      motionMs: 0,
      dogMs: 0,
      personMs: 0,
      barkMs: 0,
      unsummarisedMs: cameraId === "fake-2" ? 2 * HOUR : 0,
      tierMs: t,
    });
    return recordingActivityDaysSchema.parse({
      timezone: "UTC",
      days: [
        day("2026-12-06", "fake-1", tierMs(20, 2, 1, 1)),
        day("2026-12-07", "fake-1", tierMs(10, 1, 0, 1)),
        day("2026-12-07", "fake-2", tierMs(5, 3, 0, 0)),
      ],
    });
  }

  it("lists the last days in the zone by calendar, across a month end", () => {
    const at = Date.UTC(2026, 11, 2, 12);
    expect(lastDayKeys("UTC", at, 4)).toEqual([
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
    ]);
    // 23:30 UTC on 2 Dec is already 3 Dec in Auckland.
    expect(lastDayKeys("Pacific/Auckland", Date.UTC(2026, 11, 2, 23, 30), 1)).toEqual([
      "2026-12-03",
    ]);
  });

  it("fills the grid per camera with empty days and sums the hours", () => {
    const report = daysFixture();
    const grid = recordingDayGrid(report.days, ["2026-12-05", "2026-12-06", "2026-12-07"]);
    expect(grid.map((c) => c.cameraId)).toEqual(["fake-1", "fake-2"]);
    expect(grid[1]?.cells.map((c) => c.recordedMs)).toEqual([0, 0, 8 * HOUR]);
    const totals = activityTotals(report.days);
    expect(totals).toEqual({
      activeMs: 3 * HOUR,
      motionMs: 6 * HOUR,
      quietMs: 35 * HOUR,
      unsummarisedMs: 2 * HOUR,
    });
    expect(activitySentence(7, totals)).toBe(
      "Last 7 days: 3 h with activity, 6 h movement only, 35 h quiet.",
    );
  });

  it("renders per camera rows with a hidden table and switches to 30 days", async () => {
    const stub = fetchStub({ "GET /api/summaries/recording-days": { body: daysFixture() } });
    vi.stubGlobal("fetch", stub.fetch);
    renderWith(
      <RecordingActivityCard nameOf={(id) => (id === "fake-1" ? "Front garden" : "Back garden")} />,
    );
    expect(
      await screen.findByText("Last 7 days: 3 h with activity, 6 h movement only, 35 h quiet."),
    ).toBeTruthy();
    expect(screen.getAllByText("Front garden").length).toBeGreaterThan(0);
    expect(screen.getByText(/2 h of footage is not sorted yet/)).toBeTruthy();
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(1 + 2 * 7);
    expect(new URL(stub.calls[0]?.url ?? "", "http://x").searchParams.get("days")).toBe("7");

    fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    await waitFor(() => expect(stub.calls.some((c) => c.url.includes("days=30"))).toBe(true));
    expect(
      await screen.findByText("Last 30 days: 3 h with activity, 6 h movement only, 35 h quiet."),
    ).toBeTruthy();
  });
});
