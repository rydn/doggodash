// Captions tab of the events page (docs/summaries-design.md 2.4) against fixture responses: the
// server search (GET /api/captions/search) is built separately, so these tests code against the
// shared contract only. Also the pure highlighting, the URL filters and the caption.updated event.
import {
  type CaptionHit,
  type CaptionSearch,
  captionSearchSchema,
  encodeCaptionCursor,
  type VlmStatus,
} from "@doggodash/shared/api";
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
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyServerEvent } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import {
  captionMetaText,
  captionsEmptyKind,
  flattenCaptionPages,
  highlightCaption,
} from "../src/pages/events/caption-search-math.js";
import {
  captionFilterQuery,
  clearedEventsSearch,
  type EventsSearch,
  episodeFilterQuery,
  eventsTab,
  filterCount,
  parseEventsSearch,
  patchEventsSearch,
  switchEventsTab,
  trackFilterQuery,
} from "../src/pages/events/filters.js";
import { EventsPage } from "../src/pages/events/index.js";
import { EVENT_T0 } from "./events-fixtures.js";
import { cameraFixture } from "./fixtures.js";

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function hitFixture(overrides: Partial<CaptionHit> = {}): CaptionHit {
  return {
    id: 11,
    text: "Dog A digs near the fence while Dog B watches.",
    model: "qwen3-vl-2b-instruct-q4_k_m",
    provider: "local",
    createdMs: EVENT_T0 + 60_000,
    subjectKind: "track",
    subjectId: 3,
    cameraId: "fake-1",
    startMs: EVENT_T0,
    endMs: EVENT_T0 + 30_000,
    promptVersion: 3,
    topBehaviour: "digging",
    ...overrides,
  };
}

function vlmStatusFixture(state: VlmStatus["state"]): VlmStatus {
  return {
    state,
    reason: null,
    sinceMs: EVENT_T0,
    model: null,
    queued: 0,
    done24h: 0,
    failed24h: 0,
    skipped24h: 0,
    latencyP50Ms: null,
    rssBytes: null,
    lastJobMs: null,
    provider: "local",
    localSupported: true,
    gemini: {
      allowed: true,
      keySet: false,
      calls24h: 0,
      cap: 200,
      inputTokens24h: 0,
      outputTokens24h: 0,
      backoffUntilMs: null,
    },
  };
}

const trackHit = hitFixture();
const barkHit = hitFixture({
  id: 10,
  text: "A dog barks at the gate.",
  subjectKind: "bark",
  subjectId: 7,
  startMs: EVENT_T0 - 3_600_000,
  endMs: EVENT_T0 - 3_590_000,
  topBehaviour: null,
});
const olderHit = hitFixture({
  id: 9,
  text: "Dog B sleeps on the mat.",
  subjectId: 2,
  startMs: EVENT_T0 - 7_200_000,
  topBehaviour: "sleeping",
});

describe("caption search math", () => {
  const joined = (text: string, q: string) =>
    highlightCaption(text, q)
      .map((s) => s.text)
      .join("");
  const marked = (text: string, q: string) =>
    highlightCaption(text, q)
      .filter((s) => s.match)
      .map((s) => s.text);

  it("marks whole words that start with a query token, keeping the text intact", () => {
    const text = "Dog A digs near the fence, then digs again.";
    expect(marked(text, "dig fen")).toEqual(["digs", "fence", "digs"]);
    expect(joined(text, "dig fen")).toBe(text);
    expect(marked(text, "DIG")).toEqual(["digs", "digs"]);
  });

  it("ignores operators, quotes, one-letter runs and diacritics like the server", () => {
    const text = "Dog A runs past the café.";
    expect(marked(text, '"cafe" OR NEAR(a')).toEqual(["café"]);
    expect(marked(text, "a")).toEqual([]);
    expect(highlightCaption(text, "")).toEqual([{ text, match: false }]);
    expect(highlightCaption("", "dog")).toEqual([]);
  });

  it("never yields HTML: a caption with markup stays text", () => {
    const text = "<b>dog</b> sits";
    const segments = highlightCaption(text, "dog");
    expect(segments.map((s) => s.text).join("")).toBe(text);
    expect(segments.find((s) => s.match)?.text).toBe("dog");
  });

  it("flattens pages newest first without repeated rows", () => {
    expect(
      flattenCaptionPages([{ items: [trackHit, barkHit] }, { items: [barkHit, olderHit] }]).map(
        (h) => h.id,
      ),
    ).toEqual([11, 10, 9]);
  });

  it("writes the provenance line with model, prompt version and age", () => {
    expect(captionMetaText(trackHit, trackHit.createdMs + 2 * 3_600_000)).toMatch(
      /^Local · qwen3-vl-2b-instruct-q4_k_m, prompt v3, .*2/,
    );
  });

  it("names the provider: Local or Gemini", () => {
    const hit = { ...trackHit, provider: "gemini" as const, model: "gemini-3.5-flash-lite" };
    expect(captionMetaText(hit, hit.createdMs)).toMatch(
      /^Gemini · gemini-3.5-flash-lite, prompt v3/,
    );
  });

  it("tells nothing-matches from no-captions and VLM off", () => {
    expect(captionsEmptyKind({ filtered: true, anyCaptions: true, vlmState: "off" })).toBe(
      "nothing_matches",
    );
    expect(captionsEmptyKind({ filtered: true, anyCaptions: false, vlmState: "off" })).toBe(
      "vlm_off",
    );
    expect(captionsEmptyKind({ filtered: false, anyCaptions: false, vlmState: "ready" })).toBe(
      "none_yet",
    );
    expect(captionsEmptyKind({ filtered: false, anyCaptions: false, vlmState: "no_model" })).toBe(
      "vlm_off",
    );
  });
});

describe("caption filters in the URL", () => {
  it("parses the Captions tab, its search text and filters", () => {
    expect(
      parseEventsSearch({
        tab: "captions",
        q: "  digging fence ",
        subject: "bark",
        behaviour: "digging",
      }),
    ).toEqual({ tab: "captions", q: "digging fence", subject: "bark", behaviour: "digging" });
    expect(parseEventsSearch({ tab: "captions", q: 42 })).toEqual({ tab: "captions", q: "42" });
    expect(parseEventsSearch({ tab: "nope", q: "  ", subject: "dog", behaviour: "x" })).toEqual({});
    expect(parseEventsSearch({ q: "x".repeat(150) }).q).toHaveLength(100);
    expect(eventsTab({ tab: "captions" })).toBe("captions");
  });

  it("builds the search query, with subject as the contract's kind", () => {
    expect(
      captionFilterQuery({
        tab: "captions",
        q: "dig",
        camera: "fake-1",
        subject: "track",
        behaviour: "digging",
      }),
    ).toEqual({
      ok: true,
      query: { q: "dig", cameraId: "fake-1", kind: "track", behaviour: "digging" },
    });
    expect(captionFilterQuery({ from: "2026-12-03", to: "2026-12-01" }).ok).toBe(false);
  });

  it("never narrows the Tracks or Barks tabs", () => {
    const search: EventsSearch = {
      camera: "fake-1",
      q: "dig",
      subject: "bark",
      behaviour: "digging",
    };
    expect(trackFilterQuery(search)).toEqual({ ok: true, query: { cameraId: "fake-1" } });
    expect(episodeFilterQuery(search)).toEqual({ ok: true, query: { cameraId: "fake-1" } });
    expect(filterCount(search, "tracks")).toBe(1);
    expect(filterCount(search, "barks")).toBe(1);
    expect(filterCount(search, "captions")).toBe(3);
  });

  it("switches tabs, closes drawers and keeps the search text on Clear", () => {
    const search: EventsSearch = { tab: "captions", q: "dig", subject: "track", track: 3 };
    expect(switchEventsTab(search, "tracks")).toEqual({ q: "dig", subject: "track" });
    expect(switchEventsTab({}, "captions")).toEqual({ tab: "captions" });
    expect(clearedEventsSearch(search)).toEqual({ tab: "captions", q: "dig" });
    expect(patchEventsSearch(search, { behaviour: "eating" })).toEqual({
      tab: "captions",
      q: "dig",
      subject: "track",
      behaviour: "eating",
    });
  });
});

describe("applyServerEvent (caption.updated)", () => {
  it("refreshes captions, summaries and the digest, nothing else", () => {
    const client = new QueryClient();
    const keys = {
      subject: queryKeys.captions.subject("track:3"),
      search: queryKeys.captions.search({ q: "dig" }),
      summary: [...queryKeys.summaries.all(), "window", { from: 1 }],
      digest: [...queryKeys.stats.digest(), "2026-12-03"],
      overview: queryKeys.stats.overview(undefined),
      tracks: queryKeys.analytics.trackList({}),
      barks: queryKeys.audio.episodeList({}),
    };
    for (const key of Object.values(keys)) client.setQueryData(key, {});
    applyServerEvent(client, {
      type: "caption.updated",
      subjectKind: "track",
      subjectId: 3,
      cameraId: "fake-1",
    });
    const invalidated = (key: readonly unknown[]) =>
      client.getQueryState(key)?.isInvalidated ?? false;
    expect(invalidated(keys.subject)).toBe(true);
    expect(invalidated(keys.search)).toBe(true);
    expect(invalidated(keys.summary)).toBe(true);
    expect(invalidated(keys.digest)).toBe(true);
    expect(invalidated(keys.overview)).toBe(false);
    expect(invalidated(keys.tracks)).toBe(false);
    expect(invalidated(keys.barks)).toBe(false);
  });
});

type Reply = { status?: number; body?: unknown } | undefined;

function stubApi(handler: (url: URL) => Reply): URL[] {
  const calls: URL[] = [];
  const stub = async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(url);
    const reply = handler(url);
    if (!reply) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: `no route ${url.pathname}` } }),
        { status: 404 },
      );
    }
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  vi.stubGlobal("fetch", stub as typeof fetch);
  return calls;
}

function Harness({ initial, seen }: { initial: EventsSearch; seen: EventsSearch[] }) {
  const [search, setSearch] = useState(initial);
  return (
    <EventsPage
      search={search}
      onSearchChange={(next) => {
        seen.push(next);
        setSearch(next);
      }}
    />
  );
}

function renderEvents(initial: EventsSearch): EventsSearch[] {
  const seen: EventsSearch[] = [];
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <Harness initial={initial} seen={seen} />,
  });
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
  return seen;
}

/** A search reply, checked against the shared contract so the fixtures cannot drift. */
const page = (body: CaptionSearch) => ({ body: captionSearchSchema.parse(body) });

function api(opts: { hits: CaptionHit[]; vlm?: VlmStatus["state"] }) {
  return (url: URL): Reply => {
    switch (url.pathname) {
      case "/api/cameras":
        return { body: [cameraFixture({ id: "fake-1", name: "Front garden" })] };
      case "/api/vlm/status":
        return { body: vlmStatusFixture(opts.vlm ?? "ready") };
      case "/api/captions/search": {
        const q = url.searchParams.get("q");
        const items = q ? opts.hits.filter((h) => h.text.toLowerCase().includes(q)) : opts.hits;
        if (url.searchParams.get("limit") === "1")
          return page({ items: items.slice(0, 1), nextCursor: null });
        if (url.searchParams.has("cursor"))
          return page({ items: items.slice(2), nextCursor: null });
        const first = items.slice(0, 2);
        const last = first[first.length - 1];
        return page({
          items: first,
          nextCursor: items.length > 2 && last ? encodeCaptionCursor(last) : null,
        });
      }
      default:
        return undefined;
    }
  };
}

const searchCalls = (calls: URL[]) => calls.filter((u) => u.pathname === "/api/captions/search");

describe("EventsPage Captions tab", () => {
  it("is a third tab next to Tracks and Barks", async () => {
    stubApi(api({ hits: [] }));
    renderEvents({});
    expect(await screen.findByRole("radio", { name: /Captions/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Tracks/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Barks/ })).toBeTruthy();
  });

  it("lists captions newest first with highlighted matches and provenance, and pages", async () => {
    const calls = stubApi(api({ hits: [trackHit, barkHit, olderHit] }));
    renderEvents({ tab: "captions", q: "dog" });
    const list = await screen.findByRole("list", { name: "Captions" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    const first = within(list).getAllByRole("listitem")[0] as HTMLElement;
    expect([...first.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["Dog", "Dog"]);
    expect(within(first).getByText(/^Local · qwen3-vl-2b-instruct-q4_k_m, prompt v3/)).toBeTruthy();
    expect(within(first).getByText("Digging")).toBeTruthy();
    expect(screen.getByText(/can be wrong/)).toBeTruthy();
    const firstCall = searchCalls(calls)[0];
    expect(firstCall?.searchParams.get("q")).toBe("dog");
    expect(firstCall?.searchParams.has("kind")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));
    expect(
      searchCalls(calls).some((u) => u.searchParams.get("cursor") === encodeCaptionCursor(barkHit)),
    ).toBe(true);
  });

  it("opens the track drawer or the bark drawer from a row", async () => {
    stubApi(api({ hits: [trackHit, barkHit] }));
    const seen = renderEvents({ tab: "captions" });
    fireEvent.click(
      await screen.findByRole("button", { name: /^Details: Dog event, Front garden/ }),
    );
    await waitFor(() => expect(seen.at(-1)).toEqual({ tab: "captions", track: 3 }));
    fireEvent.click(screen.getByRole("button", { name: /^Details: Bark, Front garden/ }));
    await waitFor(() => expect(seen.at(-1)).toEqual({ tab: "captions", episode: 7 }));
    expect(screen.getByRole("link", { name: /^Play: Bark/ }).getAttribute("href")).toContain(
      "/timeline/fake-1",
    );
  });

  it("writes the search text to the URL after a pause, and kind chips as subject", async () => {
    const calls = stubApi(api({ hits: [trackHit, barkHit] }));
    const seen = renderEvents({ tab: "captions" });
    const box = await screen.findByRole("searchbox", { name: "Search captions" });
    fireEvent.change(box, { target: { value: "gate" } });
    expect(seen).toHaveLength(0);
    await waitFor(() => expect(seen.at(-1)).toEqual({ tab: "captions", q: "gate" }), {
      timeout: 2000,
    });
    await waitFor(() =>
      expect(searchCalls(calls).some((u) => u.searchParams.get("q") === "gate")).toBe(true),
    );
    fireEvent.click(
      within(screen.getByRole("group", { name: "Caption kind" })).getByRole("button", {
        name: "Barks",
      }),
    );
    await waitFor(() =>
      expect(seen.at(-1)).toEqual({ tab: "captions", q: "gate", subject: "bark" }),
    );
    await waitFor(() =>
      expect(searchCalls(calls).some((u) => u.searchParams.get("kind") === "bark")).toBe(true),
    );
  });

  it("explains how to turn captions on when there are none and the VLM is off", async () => {
    stubApi(api({ hits: [], vlm: "off" }));
    renderEvents({ tab: "captions" });
    expect(await screen.findByText(/Auto captions are off/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open settings" }).getAttribute("href")).toBe(
      "/settings",
    );
  });

  it("keeps existing captions searchable while the VLM is off", async () => {
    stubApi(api({ hits: [trackHit], vlm: "off" }));
    renderEvents({ tab: "captions" });
    expect(await screen.findByRole("list", { name: "Captions" })).toBeTruthy();
    expect(screen.queryByText(/Auto captions are off/)).toBeNull();
  });

  it("says nothing matches when captions exist but the search finds none", async () => {
    stubApi(api({ hits: [trackHit] }));
    renderEvents({ tab: "captions", q: "zebra" });
    expect(await screen.findByText("No captions match this search.")).toBeTruthy();
  });

  it("never sends caption keys to the tracks route", async () => {
    const calls = stubApi((url) =>
      url.pathname === "/api/analytics/tracks"
        ? { body: { tracks: [], nextCursor: null } }
        : api({ hits: [trackHit] })(url),
    );
    renderEvents({ q: "dig", subject: "bark", behaviour: "digging" });
    await waitFor(() =>
      expect(calls.some((u) => u.pathname === "/api/analytics/tracks")).toBe(true),
    );
    const tracks = calls.find((u) => u.pathname === "/api/analytics/tracks");
    for (const key of ["q", "kind", "subject", "behaviour"]) {
      expect(tracks?.searchParams.has(key)).toBe(false);
    }
    expect(searchCalls(calls)).toHaveLength(0);
  });
});
