// App shell (docs/ui-design.md section 2): the navigation list, the queue badges, the More
// sheet, the "barking now" chip and the SSE connection state store.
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { sseStatus, useServerEvents, useSseStatus } from "../src/api/events.js";
import {
  activeItem,
  groupedItems,
  moreItems,
  NAV_ITEMS,
  pageTitle,
  queueBadge,
  tabItems,
} from "../src/components/nav/nav-items.js";
import { Shell } from "../src/components/Shell.js";
import { clearToasts } from "../src/components/ui/index.js";
import { analyticsStatusFixture } from "./analytics-fixtures.js";
import { episodeFixture } from "./audio-fixtures.js";
import { trackFixture } from "./events-fixtures.js";
import { fetchStub } from "./fixtures.js";

afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
  sseStatus.set("connecting");
});

describe("nav items", () => {
  it("has the five phone tabs in order", () => {
    expect(tabItems().map((i) => i.to)).toEqual(["/", "/live", "/events", "/dogs", "/barks"]);
  });

  it("puts every non-tab destination of the design in the More sheet", () => {
    expect(moreItems().map((i) => i.label)).toEqual([
      "Stats",
      "Daily digest",
      "Label crops",
      "Review & evaluate",
      "Behaviour",
      "Label an hour",
      "Storage",
      "Health",
      "Settings",
    ]);
  });

  it("groups every destination once for the side navigation", () => {
    const groups = groupedItems();
    expect(groups.map((g) => g.group)).toEqual(["Overview", "Dogs", "Barks", "System"]);
    expect(groups.flatMap((g) => g.items)).toHaveLength(NAV_ITEMS.length);
    expect(groups[1]?.items.map((i) => i.to)).toEqual([
      "/dogs/tag",
      "/dogs",
      "/identity/label",
      "/identity/review",
      "/behaviour",
      "/behaviour/review",
    ]);
  });

  it("matches the longest destination and titles the page", () => {
    expect(activeItem("/")?.label).toBe("Home");
    expect(activeItem("/dogs/tag")?.label).toBe("Tag dogs");
    expect(activeItem("/dogs")?.label).toBe("Dogs");
    expect(activeItem("/barks/review")?.label).toBe("Review barks");
    expect(activeItem("/behaviour/review")?.label).toBe("Review behaviour");
    expect(activeItem("/livestream")).toBeUndefined();
    expect(activeItem("/digest")?.label).toBe("Daily digest");
    expect(activeItem("/digest/2026-12-06")?.label).toBe("Daily digest");
    expect(pageTitle("/digest/2026-12-06")).toBe("Daily digest");
    expect(pageTitle("/camera/fake-1")).toBe("Camera");
    expect(pageTitle("/timeline/fake-1")).toBe("Timeline");
    expect(pageTitle("/events")).toBe("Events");
    expect(pageTitle("/nowhere")).toBe("DoggoDash");
  });

  it("formats queue badges", () => {
    expect(queueBadge(0, false)).toBeNull();
    expect(queueBadge(7, false)).toBe("7");
    expect(queueBadge(20, false)).toBe("20+");
    expect(queueBadge(3, true)).toBe("20+");
  });
});

class FakeEventSource {
  static last: FakeEventSource | undefined;
  onmessage: ((ev: MessageEvent<string>) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  close() {
    this.closed = true;
  }
}

function StatusProbe({ enabled }: { enabled: boolean }) {
  useServerEvents(enabled);
  return <p data-testid="sse">{useSseStatus()}</p>;
}

describe("sseStatus", () => {
  it("follows the EventSource: connecting, open, closed on error, open again", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <StatusProbe enabled />
      </QueryClientProvider>,
    );
    const shown = () => screen.getByTestId("sse").textContent;
    const source = FakeEventSource.last;
    expect(source?.url).toBe("/api/events");
    expect(shown()).toBe("connecting");
    act(() => source?.onopen?.());
    expect(shown()).toBe("open");
    act(() => source?.onerror?.());
    expect(shown()).toBe("closed");
    act(() => source?.onopen?.());
    expect(shown()).toBe("open");
    unmount();
    expect(source?.closed).toBe(true);
    expect(sseStatus.get()).toBe("closed");
  });

  it("is closed when EventSource does not exist", () => {
    vi.stubGlobal("EventSource", undefined);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StatusProbe enabled />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("sse").textContent).toBe("closed");
  });
});

type Routes = Parameters<typeof fetchStub>[0];

function renderShell(routes: Routes, path = "/") {
  vi.stubGlobal("EventSource", FakeEventSource);
  const stub = fetchStub({
    "GET /api/auth/state": {
      body: { setupRequired: false, authenticated: true, user: { id: 1, username: "admin" } },
    },
    "POST /api/auth/logout": { status: 204 },
    ...routes,
  });
  vi.stubGlobal("fetch", stub.fetch);
  const rootRoute = createRootRoute({ component: Outlet });
  const app = createRoute({ getParentRoute: () => rootRoute, id: "app", component: Shell });
  const page = (p: string, text: string) =>
    createRoute({ getParentRoute: () => app, path: p, component: () => <h1>{text}</h1> });
  const login = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    component: () => <h1>Login page</h1>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      app.addChildren([page("/", "Home page"), page("/stats", "Stats page")]),
      login,
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { calls: stub.calls, router };
}

describe("Shell", () => {
  it("renders the tabs, the side navigation and the toast host", async () => {
    renderShell({});
    expect(await screen.findByText("Home page")).toBeTruthy();
    const tabs = screen.getByRole("navigation", { name: "Tabs" });
    expect(
      within(tabs)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Home", "Live", "Events", "Dogs", "Barks"]);
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(within(side).getByRole("link", { name: "Tag dogs" }).getAttribute("href")).toBe(
      "/dogs/tag",
    );
    expect(within(side).getByRole("link", { name: "Review barks" }).getAttribute("href")).toBe(
      "/barks/review",
    );
    expect(within(tabs).getByRole("link", { name: "Home" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(document.querySelector("[aria-live=polite]")).toBeTruthy();
  });

  it("shows the queue sizes as tab badges, open and duplicate items excluded", async () => {
    const { calls } = renderShell({
      "GET /api/analytics/tracks": {
        body: {
          tracks: [
            trackFixture({ id: 1 }),
            trackFixture({ id: 2 }),
            trackFixture({ id: 3, endMs: null }),
          ],
          nextCursor: null,
        },
      },
      "GET /api/audio/episodes": {
        body: {
          items: [
            episodeFixture({ id: 1 }),
            episodeFixture({ id: 2, duplicateOfId: 1 }),
            episodeFixture({ id: 3, endMs: null }),
          ],
          nextCursor: "1000-1",
        },
      },
    });
    const tabs = await screen.findByRole("navigation", { name: "Tabs" });
    await waitFor(() =>
      expect(within(tabs).getByRole("link", { name: /^Dogs/ }).textContent).toBe("Dogs, 2 waiting"),
    );
    await waitFor(() =>
      expect(within(tabs).getByRole("link", { name: /^Barks/ }).textContent).toBe(
        "Barks, 20+ waiting",
      ),
    );
    const urls = calls.map((c) => c.url);
    expect(urls).toContain("/api/analytics/tracks?class=dog&identity=unknown&limit=20");
    expect(urls).toContain("/api/audio/episodes?review=unreviewed&limit=20");
  });

  it("shows Barking now while an episode is open, and Offline while SSE is down", async () => {
    const status = analyticsStatusFixture();
    const camera = status.cameras[0];
    if (!camera?.audio) throw new Error("fixture has no audio");
    const barking = {
      ...status,
      cameras: [{ ...camera, audio: { ...camera.audio, openEpisodeId: 5 } }],
    };
    renderShell({ "GET /api/analytics/status": { body: barking } });
    const chip = await screen.findByRole("link", { name: "Barking now: open barks" });
    expect(chip.getAttribute("href")).toBe("/events?tab=barks");
    expect(screen.queryByText("Offline")).toBeNull();
    act(() => FakeEventSource.last?.onerror?.());
    expect(screen.getByText("Offline")).toBeTruthy();
    act(() => FakeEventSource.last?.onopen?.());
    expect(screen.queryByText("Offline")).toBeNull();
  });

  it("opens the More sheet with the other destinations and logs out from it", async () => {
    const { calls, router } = renderShell({});
    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    const sheet = await screen.findByRole("dialog");
    const more = within(sheet).getByRole("navigation", { name: "More" });
    expect(
      within(more)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(moreItems().map((i) => i.label));
    expect(within(sheet).getByText("admin")).toBeTruthy();

    fireEvent.click(within(more).getByRole("link", { name: "Stats" }));
    expect(await screen.findByText("Stats page")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Log out" }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(calls.some((c) => c.url === "/api/auth/logout" && c.init.method === "POST")).toBe(true);
  });
});
