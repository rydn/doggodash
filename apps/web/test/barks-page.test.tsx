// Phase 3 web (T10): the events page's Barks tab and drawer, the bark SSE invalidations, the
// health card's audio column, the settings page's bark section and the camera's audio
// overrides, against fixture responses (the audio routes are built in parallel).
import { apiRoutes, encodeEpisodeCursor } from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyServerEvent } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import { detectionDraft, detectionPatch, draftOverrides } from "../src/pages/camera/CameraPage.js";
import { barkingNow } from "../src/pages/events/barks/BarkList.js";
import {
  barkClipWindow,
  effectiveThresholds,
  reviewForKey,
  scoreStripPoints,
  thresholdY,
} from "../src/pages/events/barks/bark-labels.js";
import {
  type EventsSearch,
  episodeFilterQuery,
  isFiltered,
  parseEventsSearch,
  patchEventsSearch,
  switchEventsTab,
} from "../src/pages/events/filters.js";
import { EventsPage } from "../src/pages/events/index.js";
import {
  audioStateText,
  describeAudioModel,
  microphoneSilent,
} from "../src/pages/health/AnalyticsCard.js";
import { HealthPage } from "../src/pages/health/index.js";
import { audioPatch } from "../src/pages/settings/AnalyticsFields.js";
import { SettingsPage } from "../src/pages/settings/index.js";
import { notificationFixture, settingsFixture, systemStatusFixture } from "./admin-fixtures.js";
import { analyticsStatusFixture, detectionFixture } from "./analytics-fixtures.js";
import { BARK_T0, episodeDetailFixture, episodeFixture, labelFixture } from "./audio-fixtures.js";
import { cameraFixture } from "./fixtures.js";

// The drawer's player is replaced by a marker element that shows what it was asked to play.
vi.mock("../src/pages/timeline/PlaybackPlayer.js", () => ({
  PlaybackPlayer: (props: {
    bounds: { startMs: number; endMs: number };
    seek: { ms: number; seq: number } | null;
    paused: boolean;
    onTime(ms: number): void;
  }) => (
    <div
      data-testid="clip-player"
      data-bounds={`${props.bounds.startMs}-${props.bounds.endMs}`}
      data-seek={props.seek ? String(props.seek.ms) : ""}
      data-paused={String(props.paused)}
    >
      <button type="button" onClick={() => props.onTime(props.bounds.endMs)}>
        reach clip end
      </button>
    </div>
  ),
}));

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = { status?: number; body?: unknown } | undefined;
type Call = { url: URL; method: string; body: unknown };

/** A fetch stub that answers from the method and parsed URL and records every call. */
function stubApi(handler: (method: string, url: URL) => Reply): Call[] {
  const calls: Call[] = [];
  const stub = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const reply = handler(method, url);
    if (!reply) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: `no route ${url.pathname}` } }),
        { status: 404 },
      );
    }
    const status = reply.status ?? 200;
    const body = status === 204 || reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(body, { status, headers: { "Content-Type": "application/json" } });
  };
  vi.stubGlobal("fetch", stub as typeof fetch);
  return calls;
}

function renderRouted(node: () => ReactNode) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "/", component: node });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return client;
}

let lastSearch: EventsSearch = {};

function Harness({ initial }: { initial: EventsSearch }) {
  const [search, setSearch] = useState(initial);
  lastSearch = search;
  return <EventsPage search={search} onSearchChange={setSearch} />;
}

const renderEvents = (initial: EventsSearch = { tab: "barks" }) =>
  renderRouted(() => <Harness initial={initial} />);

const newest = episodeFixture({ id: 3, startMs: BARK_T0 });
const howl = episodeFixture({
  id: 2,
  kind: "howl",
  startMs: BARK_T0 - 3_600_000,
  attribution: "unattributed",
  trackId: null,
  review: "confirmed",
});
const open = episodeFixture({
  id: 1,
  cameraId: "fake-2",
  startMs: BARK_T0 - 7_200_000,
  endMs: null,
  barkCount: null,
  confidence: null,
  peakScore: null,
  attribution: "pending",
  trackId: null,
  endReason: null,
});

function api(method: string, url: URL): Reply {
  const route = `${method} ${url.pathname}`;
  switch (route) {
    case "GET /api/cameras":
      return {
        body: [
          cameraFixture({ id: "fake-1", name: "Front garden" }),
          cameraFixture({ id: "fake-2", name: "Back garden", sortOrder: 1 }),
        ],
      };
    case "GET /api/audio/episodes":
      return url.searchParams.has("cursor")
        ? { body: { items: [open], nextCursor: null } }
        : { body: { items: [newest, howl], nextCursor: encodeEpisodeCursor(howl) } };
    case "GET /api/audio/episodes/3":
      return { body: episodeDetailFixture({ id: 3, startMs: BARK_T0 }) };
    case "GET /api/analytics/status":
      return { body: analyticsStatusFixture() };
    case "GET /api/settings":
      return { body: settingsFixture() };
    case "GET /api/cameras/fake-1/detection":
      return { body: detectionFixture({ overrides: { audioThresholds: { bark: 0.5 } } }) };
    case "GET /api/recordings/fake-1/timeline":
      return {
        body: {
          segments: [
            {
              id: 11,
              startMs: BARK_T0 - 30_000,
              endMs: BARK_T0 + 30_000,
              stream: "main",
              hasGap: false,
            },
          ],
          gaps: [],
        },
      };
    case "POST /api/audio/labels":
      return { status: 201, body: labelFixture({ episodeId: 3 }) };
    case "PATCH /api/audio/labels/40":
      return { body: labelFixture({ episodeId: 3, label: "not_dog" }) };
    case "POST /api/clips":
      return { body: { clipId: "clip-0001" } };
    case "GET /api/clips/clip-0001":
      return { body: { clipId: "clip-0001", state: "done", bytes: 1_200_000 } };
    default:
      return undefined;
  }
}

const episodeCalls = (calls: Call[]) =>
  calls.filter((c) => c.method === "GET" && c.url.pathname === "/api/audio/episodes");

describe("events search for the Barks tab", () => {
  it("keeps the tab and the bark filters, and drops bad values", () => {
    expect(
      parseEventsSearch({
        tab: "barks",
        kind: "howl",
        attribution: "visible",
        review: "unreviewed",
        episode: "12",
      }),
    ).toEqual({
      tab: "barks",
      kind: "howl",
      attribution: "visible",
      review: "unreviewed",
      episode: 12,
    });
    expect(
      parseEventsSearch({ tab: "tracks", kind: "meow", review: "maybe", episode: -1 }),
    ).toEqual({});
  });

  it("closes the drawers on a filter change and keeps the filters across tabs", () => {
    const search: EventsSearch = { tab: "barks", camera: "fake-1", kind: "bark", episode: 3 };
    expect(patchEventsSearch(search, { review: "rejected" })).toEqual({
      tab: "barks",
      camera: "fake-1",
      kind: "bark",
      review: "rejected",
    });
    expect(switchEventsTab(search, "tracks")).toEqual({ camera: "fake-1", kind: "bark" });
    expect(switchEventsTab({ camera: "fake-1", track: 2 }, "barks")).toEqual({
      tab: "barks",
      camera: "fake-1",
    });
    expect(isFiltered({ tab: "barks", kind: "bark" }, "barks")).toBe(true);
    expect(isFiltered({ kind: "bark", episode: 1 }, "tracks")).toBe(false);
  });

  it("maps the filters to the episode list query", () => {
    const q = episodeFilterQuery({
      tab: "barks",
      camera: "fake-1",
      from: "2026-12-01",
      to: "2026-12-02",
      kind: "growl",
      attribution: "other_camera",
      review: "corrected",
      class: "cat",
    });
    expect(q.ok && q.query).toMatchObject({
      cameraId: "fake-1",
      kind: "growl",
      attribution: "other_camera",
      review: "corrected",
    });
    expect(q.ok && q.query.from !== undefined && q.query.to !== undefined).toBe(true);
    expect(q.ok && "class" in q.query).toBe(false);
    expect(episodeFilterQuery({ from: "2026-12-03", to: "2026-12-01" }).ok).toBe(false);
  });
});

describe("bark helpers", () => {
  it("plays the stored clip window, or 8 s from the preroll", () => {
    expect(barkClipWindow(newest)).toEqual({ startMs: BARK_T0 - 3_000, endMs: BARK_T0 + 5_000 });
    expect(barkClipWindow({ ...newest, clipStartMs: null, clipEndMs: null })).toEqual({
      startMs: BARK_T0 - 3_000,
      endMs: BARK_T0 + 5_000,
    });
  });

  it("draws score strips and threshold lines in the box", () => {
    expect(scoreStripPoints([0, 255, 51], 100, 10)).toBe("0,10 50,0 100,8");
    expect(scoreStripPoints([255], 100, 10)).toBe("0,0 100,0");
    expect(scoreStripPoints([], 100, 10)).toBe("");
    expect(thresholdY(0.35, 10)).toBe(6.5);
  });

  it("maps keys 1-7 to labels and merges per-camera thresholds", () => {
    expect(reviewForKey("1")).toBe("bark");
    expect(reviewForKey("5")).toBe("not_dog");
    expect(reviewForKey("7")).toBe("unsure");
    expect(reviewForKey("8")).toBeNull();
    expect(
      effectiveThresholds({ bark: 0.35, howl: 0.3, whine: 0.3, growl: 0.3 }, { bark: 0.5 }),
    ).toEqual({ bark: 0.5, howl: 0.3, whine: 0.3, growl: 0.3 });
  });

  it("finds the cameras barking now from the status and the open episodes", () => {
    expect(
      barkingNow(
        [
          { cameraId: "fake-1", audio: { openEpisodeId: 5 } },
          { cameraId: "fake-3", audio: null },
        ],
        [
          { id: 4, cameraId: "fake-1", endMs: null },
          { id: 1, cameraId: "fake-2", endMs: null },
          { id: 2, cameraId: "fake-3", endMs: BARK_T0 },
        ],
      ),
    ).toEqual([
      { cameraId: "fake-1", episodeId: 5 },
      { cameraId: "fake-2", episodeId: 1 },
    ]);
  });
});

describe("bark SSE events", () => {
  it("invalidate the bark lists, the camera's bark lane and the status", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    applyServerEvent(client, {
      type: "bark.started",
      cameraId: "fake-1",
      episodeId: 3,
      kind: "bark",
      startMs: BARK_T0,
    });
    const keys = spy.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toEqual([
      ["audio", "markers", "fake-1"],
      queryKeys.audio.episodes(),
      ["audio", "episode", 3],
      queryKeys.analytics.status(),
    ]);
  });

  it("bark.updated refreshes episodes, labels and lanes but not the waveform or exports", () => {
    const client = new QueryClient();
    const keys = {
      waveform: ["audio", "waveform", "fake-1", BARK_T0, BARK_T0 + 3_600_000],
      exportJob: ["audio", "export", "job-1"],
      episodes: ["audio", "episodes", "list", {}],
      labelEpisode: ["audio", "episode", 3],
      markers: ["audio", "markers", "fake-1", BARK_T0, BARK_T0 + 1000],
      labels: ["audio", "labels", "fake-1", BARK_T0, BARK_T0 + 1000],
      spans: ["audio", "label-spans"],
      evaluation: ["audio", "evaluation", { heldOut: true }],
      other: ["cameras", "list"],
    };
    for (const key of Object.values(keys)) client.setQueryData(key, { cached: true });
    applyServerEvent(client, { type: "bark.updated", episodeId: 3 });
    const invalidated = Object.fromEntries(
      Object.entries(keys).map(([name, key]) => [
        name,
        client.getQueryState(key)?.isInvalidated ?? null,
      ]),
    );
    expect(invalidated).toEqual({
      waveform: false,
      exportJob: false,
      episodes: true,
      labelEpisode: true,
      markers: true,
      labels: true,
      spans: true,
      evaluation: true,
      other: false,
    });
  });
});

describe("EventsPage Barks tab", () => {
  it("switches tabs in the URL search and lists barks newest first", async () => {
    const calls = stubApi(api);
    renderEvents({ camera: "fake-1" });
    await screen.findByRole("list", { name: "Events" }).catch(() => undefined);
    // Tracks / Barks is a segmented control (radiogroup).
    fireEvent.click(screen.getByRole("radio", { name: "Barks" }));
    expect(lastSearch).toEqual({ tab: "barks", camera: "fake-1" });
    expect(screen.getByRole("radio", { name: "Barks" }).getAttribute("aria-checked")).toBe("true");

    const list = await screen.findByRole("list", { name: "Barks" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(episodeCalls(calls)[0]?.url.searchParams.get("cameraId")).toBe("fake-1");
    expect(episodeCalls(calls)[0]?.url.searchParams.get("limit")).toBe("50");
    const first = within(list).getByRole("button", { name: /^Details: Bark, Front garden/ });
    expect(within(first).getByText("3 barks")).toBeTruthy();
    expect(within(first).getByText("Dog in view")).toBeTruthy();
    expect(within(first).getByText("Unreviewed")).toBeTruthy();
    const play = within(list).getByRole("link", { name: /^Play: Bark/ });
    expect(play.getAttribute("href")).toContain(`/timeline/fake-1?t=${BARK_T0 - 3000}`);

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("button", { name: /^Details: Bark, Back garden/ });
    expect(episodeCalls(calls).at(-1)?.url.searchParams.get("cursor")).toBe(
      encodeEpisodeCursor(howl),
    );
    expect(within(list).getByText("ongoing")).toBeTruthy();
  });

  it("sends the bark filters and clears them but stays on the tab", async () => {
    const calls = stubApi(api);
    renderEvents();
    await screen.findByRole("list", { name: "Barks" });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "howl" } });
    fireEvent.change(screen.getByLabelText("Review"), { target: { value: "unreviewed" } });
    fireEvent.change(screen.getByLabelText("Dog"), { target: { value: "unattributed" } });
    await waitFor(() => {
      const last = episodeCalls(calls).at(-1)?.url.searchParams;
      expect(last?.get("kind")).toBe("howl");
      expect(last?.get("review")).toBe("unreviewed");
      expect(last?.get("attribution")).toBe("unattributed");
    });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() =>
      expect([...(episodeCalls(calls).at(-1)?.url.searchParams.keys() ?? [])]).toEqual(["limit"]),
    );
    expect(lastSearch).toEqual({ tab: "barks" });
  });

  it("shows a barking-now chip for a camera with an open episode", async () => {
    stubApi(api);
    renderEvents();
    await screen.findByRole("list", { name: "Barks" });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    const chip = await screen.findByRole("button", { name: "Barking now: Back garden" });
    fireEvent.click(chip);
    expect(lastSearch.episode).toBe(1);
  });

  it("reports a failed bark list", async () => {
    stubApi((method, url) => (url.pathname === "/api/cameras" ? api(method, url) : undefined));
    renderEvents();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load barks/);
  });
});

describe("BarkDrawer", () => {
  it("shows scores with thresholds, attribution and plays the clip window", async () => {
    stubApi(api);
    renderEvents({ tab: "barks", episode: 3 });
    // The drawer is a Sheet (bottom sheet on phones): a dialog named by its heading.
    const drawer = await screen.findByRole("dialog", { name: "Bark · Front garden" });
    await within(drawer).findByRole("heading", { name: "Bark · Front garden" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");

    // The camera overrides the bark threshold (0.5); the others are global.
    const bark = await within(drawer).findByRole("img", {
      name: "Bark scores, peak 93 %, threshold 50 %",
    });
    // 40/255 of 32 px from the bottom.
    expect(bark.querySelector("polyline")?.getAttribute("points")).toMatch(/^0,26\.98 /);
    expect(
      within(drawer).getByRole("img", { name: "Howl scores, peak 10 %, threshold 30 %" }),
    ).toBeTruthy();

    expect(within(drawer).getByRole("link", { name: "Dog track #7" }).getAttribute("href")).toBe(
      "/events?track=7",
    );
    expect(within(drawer).getByText(/on Back garden, 30 % overlap/)).toBeTruthy();
    expect(within(drawer).getByText("Went quiet")).toBeTruthy();
    expect(within(drawer).getByText("yamnet, bark head v2")).toBeTruthy();

    const player = within(drawer).getByTestId("clip-player");
    expect(player.getAttribute("data-bounds")).toBe(`${BARK_T0 - 3000}-${BARK_T0 + 5000}`);
    const play = within(drawer).getByRole("button", { name: "Play clip" }) as HTMLButtonElement;
    await waitFor(() => expect(play.disabled).toBe(false));
    fireEvent.click(play);
    expect(player.getAttribute("data-seek")).toBe(String(BARK_T0 - 3000));
    expect(player.getAttribute("data-paused")).toBe("false");
    fireEvent.click(within(drawer).getByRole("button", { name: "reach clip end" }));
    expect(player.getAttribute("data-paused")).toBe("true");
    expect(within(drawer).getByRole("button", { name: "Replay clip" })).toBeTruthy();

    fireEvent.keyDown(drawer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastSearch).toEqual({ tab: "barks" });
  });

  it("reviews with the buttons and keys 1-7", async () => {
    const calls = stubApi(api);
    renderEvents({ tab: "barks", episode: 3 });
    const drawer = await screen.findByRole("dialog");
    const review = await within(drawer).findByRole("group", { name: "Review" });
    fireEvent.click(within(review).getByRole("button", { name: /Bark$/ }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === "POST" && c.url.pathname === "/api/audio/labels"),
      ).toBeTruthy(),
    );
    expect(
      calls.find((c) => c.method === "POST" && c.url.pathname === "/api/audio/labels")?.body,
    ).toEqual({
      cameraId: "fake-1",
      episodeId: 3,
      startMs: BARK_T0,
      endMs: BARK_T0 + 4000,
      label: "bark",
    });
    // The detail is refetched after the review.
    await waitFor(() =>
      expect(
        calls.filter((c) => c.url.pathname === "/api/audio/episodes/3").length,
      ).toBeGreaterThan(1),
    );

    // Typing in a field is not a shortcut.
    const before = calls.length;
    const filterInput = screen.getByLabelText("From");
    fireEvent.keyDown(filterInput, { key: "5" });
    expect(calls.slice(before).some((c) => c.method !== "GET")).toBe(false);
  });

  it("patches the existing label on a second review", async () => {
    const calls = stubApi((method, url) =>
      url.pathname === "/api/audio/episodes/3"
        ? {
            body: episodeDetailFixture({
              id: 3,
              review: "confirmed",
              label: labelFixture({ id: 40, episodeId: 3 }),
            }),
          }
        : api(method, url),
    );
    renderEvents({ tab: "barks", episode: 3 });
    const drawer = await screen.findByRole("dialog");
    const review = await within(drawer).findByRole("group", { name: "Review" });
    expect(within(review).getByRole("button", { name: /Bark$/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(drawer).getByText("Confirmed (labelled Bark)")).toBeTruthy();
    fireEvent.keyDown(window, { key: "5" });
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === "PATCH" && c.url.pathname === "/api/audio/labels/40")?.body,
      ).toEqual({ label: "not_dog" }),
    );
  });

  it("cannot review an open episode", async () => {
    stubApi((method, url) =>
      url.pathname === "/api/audio/episodes/3"
        ? {
            body: episodeDetailFixture({
              id: 3,
              endMs: null,
              endReason: null,
              scores: null,
              peaks: null,
              windows: null,
              positiveWindows: null,
            }),
          }
        : api(method, url),
    );
    renderEvents({ tab: "barks", episode: 3 });
    const drawer = await screen.findByRole("dialog");
    const review = await within(drawer).findByRole("group", { name: "Review" });
    for (const button of within(review).getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect(within(drawer).getByText("Still barking")).toBeTruthy();
    expect(within(drawer).getByText("Scores appear once the episode has ended.")).toBeTruthy();
  });

  it("saves the clip window through the clip export", async () => {
    const calls = stubApi(api);
    renderEvents({ tab: "barks", episode: 3 });
    const drawer = await screen.findByRole("dialog");
    fireEvent.click(await within(drawer).findByRole("button", { name: "Save clip" }));
    const link = await within(drawer).findByRole("link", { name: "Download clip" });
    expect(link.getAttribute("href")).toBe(
      apiRoutes.recordings.clipFile.path.replace(":clipId", "clip-0001"),
    );
    expect(calls.find((c) => c.method === "POST" && c.url.pathname === "/api/clips")?.body).toEqual(
      { cameraId: "fake-1", fromMs: BARK_T0 - 3000, toMs: BARK_T0 + 5000 },
    );
  });
});

describe("HealthPage audio", () => {
  it("describes each camera's listener and the audio model", async () => {
    const status = analyticsStatusFixture();
    const [first, second] = status.cameras;
    if (!first?.audio || !second) throw new Error("fixture lacks audio");
    const silent = {
      ...second,
      audio: { ...first.audio, levelDbfs: -95, floorDbfs: -96, gateOpenRatio: 0 },
    };
    stubApi((method, url) => {
      switch (`${method} ${url.pathname}`) {
        case "GET /api/system/status":
          return { body: systemStatusFixture() };
        case "GET /api/cameras":
          return {
            body: [
              cameraFixture({ id: "fake-1", name: "Front garden" }),
              cameraFixture({ id: "fake-2", name: "Back garden" }),
            ],
          };
        case "GET /api/health/streams":
          return { body: [] };
        case "GET /api/notifications":
          return { body: [notificationFixture()] };
        case "GET /api/analytics/status":
          return { body: analyticsStatusFixture({ cameras: [first, silent] }) };
        default:
          return undefined;
      }
    });
    renderRouted(HealthPage);
    const card = await screen.findByRole("region", { name: "Analytics" });
    expect(
      await within(card).findByText(`yamnet (sha256 ${"cd".repeat(6)}…), bark head v2`),
    ).toBeTruthy();
    const table = within(card).getByRole("table", { name: "Analytics per camera" });
    expect(within(table).getByRole("columnheader", { name: "Audio" })).toBeTruthy();
    const rows = within(table).getAllByRole("row");
    const front = within(rows[1] as HTMLElement);
    expect(front.getByText("listening").getAttribute("data-tone")).toBe("ok");
    expect(front.getByText("level -42 / floor -61 dBFS, gate open 12%")).toBeTruthy();
    expect(front.getByText("p95 18 ms, 0 chunks dropped, 1 restart")).toBeTruthy();
    expect(front.queryByText("Microphone silent?")).toBeNull();
    const back = within(rows[2] as HTMLElement);
    expect(back.getByText("Microphone silent?").getAttribute("data-tone")).toBe("warn");
  });

  it("labels missing audio health and models", () => {
    expect(audioStateText(null)).toEqual({ text: "no audio report", tone: "muted" });
    expect(describeAudioModel(null)).toBe("-");
    expect(
      describeAudioModel({ name: "tone", sha256: "ef".repeat(32), headVersion: null }),
    ).toMatch(/no bark head$/);
    expect(
      describeAudioModel({
        name: "yamnet",
        sha256: "ef".repeat(32),
        headVersion: 2,
        ep: { active: "cuda", error: null },
      }),
    ).toMatch(/bark head v2, on CUDA$/);
    expect(microphoneSilent(null)).toBe(false);
  });
});

describe("SettingsPage bark section", () => {
  it("sends only the changed audio settings, thresholds per kind", async () => {
    const calls = stubApi((_method, url) =>
      url.pathname === "/api/settings" ? { body: settingsFixture() } : undefined,
    );
    renderRouted(SettingsPage);
    const bark = (await screen.findByLabelText("Bark threshold (0.05-0.99)")) as HTMLInputElement;
    expect(bark.value).toBe("0.35");
    fireEvent.change(bark, { target: { value: "0.42" } });
    fireEvent.change(screen.getByLabelText("Ignore sounds quieter than (dBFS)"), {
      target: { value: "-55" },
    });
    fireEvent.click(screen.getByLabelText("Keep footage around barks as long as event footage"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
        analytics: {
          audio: { thresholds: { bark: 0.42 }, gateDbfs: -55, protectBarkFootage: true },
        },
      }),
    );
  });

  it("blocks saving without any bark kind", async () => {
    stubApi((_method, url) =>
      url.pathname === "/api/settings" ? { body: settingsFixture() } : undefined,
    );
    renderRouted(SettingsPage);
    const report = await screen.findByRole("group", { name: "Report" });
    for (const label of ["Bark", "Howl", "Whine", "Growl"]) {
      fireEvent.click(within(report).getByLabelText(label));
    }
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/at least one kind of bark/);
  });

  it("diffs audio settings", () => {
    const a = settingsFixture().analytics.audio;
    expect(audioPatch(a, { ...a })).toBeNull();
    expect(audioPatch(a, { ...a, enabled: false, kinds: ["bark"] })).toEqual({
      enabled: false,
      kinds: ["bark"],
    });
  });
});

describe("CameraPage audio overrides", () => {
  it("round-trips the bark switch and thresholds through the draft", () => {
    const current = detectionFixture({
      overrides: { audioEnabled: false, audioThresholds: { howl: 0.6 } },
    });
    const draft = detectionDraft(current);
    expect(draft.audioEnabled).toBe("off");
    expect(draft.audioThresholds).toEqual({ bark: "", howl: "0.6", whine: "", growl: "" });
    expect(draftOverrides(draft)).toEqual({ audioEnabled: false, audioThresholds: { howl: 0.6 } });
    expect(detectionPatch(current, draft)).toBeNull();
    const changed = {
      ...draft,
      audioEnabled: "" as const,
      audioThresholds: { ...draft.audioThresholds, bark: "0.5" },
    };
    expect(detectionPatch(current, changed)).toEqual({
      overrides: { audioThresholds: { bark: 0.5, howl: 0.6 } },
    });
  });
});
