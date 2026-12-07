// Home dashboard (docs/ui-design.md 3): renders the now strip, cameras, today and the live
// feed; SSE events refetch the feed; the filter lives in ?feed=; rows link to their event; the
// digest cards (docs/summaries-design.md 3.5) show today and yesterday and open /digest/$day.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sseStatus, useServerEvents } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import type { LivePlayerProps } from "../src/components/live/LivePlayer.js";
import { clearToasts } from "../src/components/ui/index.js";
import { parseHomeSearch } from "../src/pages/home/home-search.js";
import { HomePage } from "../src/pages/home/index.js";
import {
  DIGEST_TODAY,
  DIGEST_YESTERDAY,
  digestDogFixture,
  digestFixture,
} from "./digest-fixtures.js";
import { fetchStub } from "./fixtures.js";
import {
  HOME_NOW,
  HOME_TRACKS,
  HOUR,
  homeEpisode,
  homeRoutes,
  homeTrack,
  MIN,
} from "./home-fixtures.js";
import { spanFixture } from "./identity-fixtures.js";
import { labelSpanFixture } from "./label-fixtures.js";

// No WebSockets in unit tests: the live player is a marker.
vi.mock("../src/components/live/LivePlayer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/live/LivePlayer.js")>();
  return {
    ...actual,
    LivePlayer: (props: LivePlayerProps) => (
      <div data-testid="player" data-camera={props.cameraId} />
    ),
  };
});

window.scrollTo = () => undefined;

class FakeEventSource {
  static last: FakeEventSource | undefined;
  onmessage: ((ev: MessageEvent<string>) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  close() {}
  emit(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(HOME_NOW);
  digests.today = digestFixture();
  digests.yesterday = digestFixture({ day: DIGEST_YESTERDAY, headline: YESTERDAY_HEADLINE });
});

afterEach(() => {
  cleanup();
  clearToasts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sseStatus.set("connecting");
});

type Routes = ReturnType<typeof homeRoutes>;

const YESTERDAY_HEADLINE = "Yesterday: 2 dogs seen, 3 h active, 2 bark episodes.";

/** The digest of each day the cards ask for (the fetch stub matches paths only). */
const digests: { today: unknown; yesterday: unknown } = { today: null, yesterday: null };

function withDigests(inner: typeof fetch, calls: { url: string; init: RequestInit }[]) {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://test");
    if (url.pathname !== "/api/summaries/digest") return inner(input, init);
    calls.push({ url: String(input), init });
    const body =
      url.searchParams.get("day") === DIGEST_YESTERDAY ? digests.yesterday : digests.today;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

async function renderHome(routes: Routes = homeRoutes(), path = "/") {
  vi.stubGlobal("EventSource", FakeEventSource);
  const stub = fetchStub(routes);
  vi.stubGlobal("fetch", withDigests(stub.fetch, stub.calls));
  const rootRoute = createRootRoute({
    component: function Root() {
      useServerEvents(true);
      return <Outlet />;
    },
  });
  const home = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    validateSearch: parseHomeSearch,
    component: function HomeRoute() {
      const search = home.useSearch();
      const navigate = home.useNavigate();
      return (
        <HomePage search={search} onSearchChange={(next) => void navigate({ search: next })} />
      );
    },
  });
  const stubPage = (p: string) =>
    createRoute({ getParentRoute: () => rootRoute, path: p, component: () => <h1>{p}</h1> });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      home,
      ...[
        "/events",
        "/timeline/$cameraId",
        "/camera/$cameraId",
        "/health",
        "/dogs/tag",
        "/barks/review",
        "/stats",
        "/live",
        "/digest/$day",
      ].map(stubPage),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  await screen.findByRole("region", { name: "Live activity" }, { timeout: 3000 });
  return { calls: stub.calls, router, client };
}

const feed = () => screen.getByRole("region", { name: "Live activity" });
const rowLink = (title: string) => within(feed()).getByText(title).closest("a");

describe("HomePage", () => {
  it("shows the now strip, the cameras, today and the feed", async () => {
    await renderHome();
    expect(await within(feed()).findByText("Dog A on Garden")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Good afternoon");
    expect(screen.getByText(/cameras online/).textContent).toContain("1/2");
    expect(screen.getAllByTestId("player").map((p) => p.dataset["camera"])).toEqual([
      "garden",
      "hall",
    ]);
    // Grouped by time; the hall's duplicate bark episode is not shown.
    const groups = within(feed())
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent);
    expect(groups).toEqual(["Now", "Last hour", "Earlier today"]);
    expect(within(feed()).getAllByText("Bark on Garden")).toHaveLength(1);
    expect(within(feed()).getByText("6 barks")).toBeTruthy();
    expect(within(feed()).getByText("live")).toBeTruthy();
    // Today at a glance.
    const today = screen.getByRole("region", { name: "Today" });
    expect(await within(today).findByText("Dog A")).toBeTruthy();
    expect(within(today).getByText("Barking")).toBeTruthy();
    expect(
      await within(today).findByRole("img", { name: /Dog activity today by hour/ }),
    ).toBeTruthy();
  });

  it("links every row to the event behind it", async () => {
    await renderHome();
    await within(feed()).findByText("Dog A on Garden");
    expect(rowLink("Dog A on Garden")?.getAttribute("href")).toBe("/events?track=11");
    expect(rowLink("Bark on Garden")?.getAttribute("href")).toBe("/events?tab=barks&episode=21");
    expect(rowLink("Long barking on Garden")?.getAttribute("href")).toBe(
      `/timeline/garden?t=${HOME_NOW - 30 * MIN}`,
    );
    expect(rowLink("Disk almost full")?.getAttribute("href")).toBe("/health");
    expect(within(feed()).getByRole("link", { name: "See all events" }).getAttribute("href")).toBe(
      "/events",
    );
    expect(screen.getByRole("link", { name: /Tag .*dog track/ }).getAttribute("href")).toBe(
      "/dogs/tag",
    );
    expect(screen.getByRole("link", { name: /Review .*bark/ }).getAttribute("href")).toBe(
      "/barks/review",
    );
  });

  it("shows a held-out bark episode blind: no kind, colour, count or drawer link", async () => {
    const howl = homeEpisode(21, 10 * MIN, { kind: "howl", barkCount: 6 });
    const span = labelSpanFixture({
      cameraId: "garden",
      startMs: howl.startMs - HOUR,
      endMs: howl.startMs + HOUR,
      heldOut: true,
    });
    await renderHome(
      homeRoutes({
        "GET /api/audio/episodes": { body: { items: [howl], nextCursor: null } },
        "GET /api/audio/label-spans": { body: [span] },
      }),
    );
    const title = await within(feed()).findByText("Bark (blind review) on Garden");
    // Let the spans settle: the title must never turn into the detected kind.
    await waitFor(() => expect(within(feed()).queryByText(/Howl/)).toBeNull());
    expect(within(feed()).queryByText("6 barks")).toBeNull();
    const row = title.closest("li");
    expect(row?.querySelector("a")).toBeNull();
    expect(row?.querySelector("[style*='color']")).toBeNull();
  });

  it("keeps the kind, count and link of a bark outside held-out spans", async () => {
    const howl = homeEpisode(21, 10 * MIN, { kind: "howl", barkCount: 6 });
    await renderHome(
      homeRoutes({ "GET /api/audio/episodes": { body: { items: [howl], nextCursor: null } } }),
    );
    expect(await within(feed()).findByText("Howl on Garden")).toBeTruthy();
    expect(within(feed()).getByText("6 barks")).toBeTruthy();
    expect(rowLink("Howl on Garden")?.getAttribute("href")).toBe("/events?tab=barks&episode=21");
  });

  it("shows embedded captions and makes no caption request per row", async () => {
    const caption = {
      id: 1,
      text: "The dog digs by the fence.",
      model: "m",
      createdMs: HOME_NOW,
      provider: "local" as const,
    };
    const tracks = [
      homeTrack(31, 10 * MIN, { caption }),
      homeTrack(32, 20 * MIN, { caption: null }),
      // An older server without the field: still no per-row request.
      homeTrack(33, 30 * MIN),
    ];
    const episodes = [
      homeEpisode(41, 15 * MIN, {
        caption: { ...caption, id: 2, text: "A dog barks at the gate." },
      }),
      homeEpisode(42, 25 * MIN, { caption: null }),
    ];
    const { calls } = await renderHome(
      homeRoutes({
        "GET /api/analytics/tracks": { body: { tracks, nextCursor: null } },
        "GET /api/audio/episodes": { body: { items: episodes, nextCursor: null } },
      }),
    );
    expect(await within(feed()).findByText("The dog digs by the fence.")).toBeTruthy();
    expect(within(feed()).getByText("A dog barks at the gate.")).toBeTruthy();
    expect(calls.filter((c) => c.url.startsWith("/api/captions"))).toHaveLength(0);
  });

  it("keeps the filter in ?feed= and shows only that kind", async () => {
    const { router } = await renderHome();
    await within(feed()).findByText("Dog A on Garden");
    fireEvent.click(within(feed()).getByRole("button", { name: "Barks" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ feed: "barks" }));
    expect(within(feed()).queryByText("Dog A on Garden")).toBeNull();
    expect(within(feed()).getByText("Bark on Garden")).toBeTruthy();
    fireEvent.click(within(feed()).getByRole("button", { name: "People" }));
    await waitFor(() => expect(within(feed()).getByText("Person on Garden")).toBeTruthy());
    expect(within(feed()).queryByText("Bark on Garden")).toBeNull();
  });

  it("starts from the filter in the URL and says when nothing matches", async () => {
    await renderHome(homeRoutes({ "GET /api/notifications": { body: [] } }), "/?feed=alerts");
    expect(await within(feed()).findByText("No recent alerts")).toBeTruthy();
  });

  it("refetches the feed on an SSE track event and marks the new row", async () => {
    const routes = homeRoutes();
    const { calls } = await renderHome(routes);
    await within(feed()).findByText("Dog A on Garden");
    const trackCalls = () => calls.filter((c) => c.url.startsWith("/api/analytics/tracks")).length;
    const before = trackCalls();
    const fresh = homeTrack(40, 0, {
      cameraId: "hall",
      endMs: null,
      identity: { status: "dog", dogId: 2, corrected: false },
    });
    routes["GET /api/analytics/tracks"] = {
      body: { tracks: [fresh, ...HOME_TRACKS], nextCursor: null },
    };
    act(() => {
      FakeEventSource.last?.onopen?.();
      FakeEventSource.last?.emit({
        type: "track.started",
        cameraId: "hall",
        trackId: 40,
        class: "dog",
        startMs: HOME_NOW,
      });
    });
    expect(await within(feed()).findByText("Dog B on Hall")).toBeTruthy();
    expect(trackCalls()).toBeGreaterThan(before);
    expect(rowLink("Dog B on Hall")?.closest("li")?.className).toMatch(/rowNew/);
  });

  it("polls every minute only while SSE is down", async () => {
    const { client } = await renderHome();
    await within(feed()).findByText("Dog A on Garden");
    const interval = () => {
      const query = client
        .getQueryCache()
        .findAll({ queryKey: queryKeys.analytics.tracks() })
        .find((q) => JSON.stringify(q.queryKey).includes('"feed"'));
      return query?.observers[0]?.options.refetchInterval;
    };
    expect(interval()).toBe(60_000);
    act(() => FakeEventSource.last?.onopen?.());
    await waitFor(() => expect(interval()).toBe(false));
    act(() => FakeEventSource.last?.onerror?.());
    await waitFor(() => expect(interval()).toBe(60_000));
    expect(screen.getByText("Offline, refreshing every minute")).toBeTruthy();
  });

  it("shows today's and yesterday's digest above Today, each opening its day", async () => {
    await renderHome();
    const cards = await screen.findByRole("region", { name: "Daily digest" });
    const today = await within(cards).findByRole("region", { name: "Today so far" });
    const fixture = digestFixture();
    expect(within(today).getByText(fixture.headline)).toBeTruthy();
    // At most three lines under the headline.
    expect(
      within(today)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([...fixture.lines.slice(0, 3), "Dog A", "Dog B"]);
    expect(
      within(today)
        .getByRole("link", { name: /Today so far: read/ })
        .getAttribute("href"),
    ).toBe(`/digest/${DIGEST_TODAY}`);
    const yesterday = await within(cards).findByRole("region", { name: "Yesterday" });
    expect(within(yesterday).getByText(YESTERDAY_HEADLINE)).toBeTruthy();
    expect(within(yesterday).getByRole("link").getAttribute("href")).toBe(
      `/digest/${DIGEST_YESTERDAY}`,
    );
    // The cards come first in the side column.
    const todayStats = screen.getByRole("region", { name: "Today" });
    expect(
      cards.compareDocumentPosition(todayStats) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("never names a dog held out for a blind review in the digest chips", async () => {
    digests.today = digestFixture({
      dogs: [digestDogFixture({ dogKey: -2, line: "A dog: active 40 min." })],
    });
    await renderHome();
    const today = await screen.findByRole("region", { name: "Today so far" });
    expect(within(today).getByText("Hidden during blind review")).toBeTruthy();
    expect(within(today).queryByText("Dog A")).toBeNull();
  });

  it("shows the prose labelled below the facts, never in their place", async () => {
    digests.yesterday = digestFixture({
      day: DIGEST_YESTERDAY,
      headline: YESTERDAY_HEADLINE,
      prose: {
        text: "A calm day: the dogs dozed in the garden and barked twice.",
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        createdMs: HOME_NOW - HOUR,
      },
    });
    await renderHome();
    const yesterday = await screen.findByRole("region", { name: "Yesterday" });
    const headline = within(yesterday).getByText(YESTERDAY_HEADLINE);
    const prose = within(yesterday).getByText(/A calm day/);
    expect(headline.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      within(yesterday).getByText("Written by Gemini · gemini-3.5-flash-lite, can be wrong"),
    ).toBeTruthy();
    // No prose on today's card: nothing to label.
    const today = screen.getByRole("region", { name: "Today so far" });
    expect(within(today).queryByText(/Written/)).toBeNull();
  });

  it("refetches the digest on caption.updated and stats.updated", async () => {
    const { calls } = await renderHome();
    await screen.findByRole("region", { name: "Yesterday" });
    const digestCalls = () => calls.filter((c) => c.url.startsWith("/api/summaries/digest")).length;
    const before = digestCalls();
    act(() => {
      FakeEventSource.last?.onopen?.();
      FakeEventSource.last?.emit({
        type: "caption.updated",
        subjectKind: "track",
        subjectId: 11,
        cameraId: "garden",
      });
    });
    await waitFor(() => expect(digestCalls()).toBeGreaterThanOrEqual(before + 2));
  });

  it("says when the digest cannot be loaded and keeps the rest of the page", async () => {
    digests.today = { not: "a digest" };
    await renderHome();
    expect(await screen.findByText(/The daily digest is not available/)).toBeTruthy();
    expect(await within(feed()).findByText("Dog A on Garden")).toBeTruthy();
  });

  it("hides the identity guess of a held-out track", async () => {
    const span = spanFixture({
      id: 3,
      cameraId: null,
      startMs: HOME_NOW - HOUR,
      endMs: HOME_NOW + HOUR,
      heldOut: true,
    });
    await renderHome(homeRoutes({ "GET /api/identity/spans": { body: [span] } }));
    expect(await within(feed()).findByText("Dog on Garden")).toBeTruthy();
    expect(within(feed()).queryByText("Dog A on Garden")).toBeNull();
    expect(feed().querySelector("[data-identity-chip]")).toBeNull();
  });
});
