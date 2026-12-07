// Events page against fixture responses (the analytics routes are served by apps/server).
import { encodeTrackCursor } from "@doggodash/shared/api";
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
import type { EventsSearch } from "../src/pages/events/filters.js";
import { EventsPage } from "../src/pages/events/index.js";
import { EVENT_T0, trackDetailFixture, trackFixture, zoneFixture } from "./events-fixtures.js";
import { cameraFixture } from "./fixtures.js";

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = { status?: number; body?: unknown } | undefined;

/** A fetch stub that answers from the parsed URL (path and query) and records every URL. */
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
    const body = reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(body, {
      status: reply.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  vi.stubGlobal("fetch", stub as typeof fetch);
  return calls;
}

function Harness({ initial }: { initial: EventsSearch }) {
  const [search, setSearch] = useState(initial);
  return <EventsPage search={search} onSearchChange={setSearch} />;
}

function renderEvents(initial: EventsSearch = {}) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <Harness initial={initial} />,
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
}

const dog = trackFixture({ id: 3, startMs: EVENT_T0 });
const person = trackFixture({
  id: 2,
  class: "person",
  startMs: EVENT_T0 - 3_600_000,
  endMs: EVENT_T0 - 3_590_000,
  lastSeenMs: EVENT_T0 - 3_590_000,
  thumbState: "pending",
  thumbnailUrl: null,
});
const cat = trackFixture({
  id: 1,
  class: "cat",
  startMs: EVENT_T0 - 7_200_000,
  endMs: null,
  endReason: null,
  lastSeenMs: EVENT_T0 - 7_100_000,
});

function api(url: URL): Reply {
  switch (url.pathname) {
    case "/api/cameras":
      return { body: [cameraFixture({ id: "fake-1", name: "Front garden" })] };
    case "/api/cameras/fake-1/zones":
      return { body: [zoneFixture({ id: 3, name: "Lawn" })] };
    case "/api/analytics/tracks":
      return url.searchParams.has("cursor")
        ? { body: { tracks: [cat], nextCursor: null } }
        : { body: { tracks: [dog, person], nextCursor: encodeTrackCursor(person) } };
    case "/api/analytics/tracks/3":
      return { body: trackDetailFixture({ id: 3, startMs: EVENT_T0 }) };
    default:
      return undefined;
  }
}

const trackCalls = (calls: URL[]) => calls.filter((u) => u.pathname === "/api/analytics/tracks");

describe("EventsPage", () => {
  it("lists events newest first and loads older pages on demand", async () => {
    const calls = stubApi(api);
    renderEvents();
    const list = await screen.findByRole("list", { name: "Events" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /^Details: Dog, Front garden/ })).toBeTruthy();
    expect(within(list).getByText("Thumbnail pending")).toBeTruthy();
    expect(trackCalls(calls)[0]?.searchParams.get("limit")).toBe("48");
    expect(trackCalls(calls)[0]?.searchParams.has("cursor")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("button", { name: /^Details: Cat/ });
    expect(trackCalls(calls).at(-1)?.searchParams.get("cursor")).toBe(encodeTrackCursor(person));
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(within(list).getByText("ongoing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("links each event to the timeline a few seconds before it starts", async () => {
    stubApi(api);
    renderEvents();
    const play = await screen.findByRole("link", { name: /^Play: Dog/ });
    expect(play.getAttribute("href")).toContain(`/timeline/fake-1?t=${EVENT_T0 - 5000}`);
  });

  it("sends the filters with the request and picks zones of the chosen camera", async () => {
    const calls = stubApi(api);
    renderEvents();
    await screen.findByRole("list", { name: "Events" });
    expect((screen.getByLabelText("Zone") as HTMLSelectElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Class"), { target: { value: "dog" } });
    await waitFor(() => expect(trackCalls(calls).at(-1)?.searchParams.get("class")).toBe("dog"));

    fireEvent.change(screen.getByLabelText("Camera"), { target: { value: "fake-1" } });
    await screen.findByRole("option", { name: "Lawn" });
    fireEvent.change(screen.getByLabelText("Zone"), { target: { value: "3" } });
    await waitFor(() => {
      const last = trackCalls(calls).at(-1);
      expect(last?.searchParams.get("zoneId")).toBe("3");
      expect(last?.searchParams.get("cameraId")).toBe("fake-1");
      expect(last?.searchParams.get("class")).toBe("dog");
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() =>
      expect([...(trackCalls(calls).at(-1)?.searchParams.keys() ?? [])]).toEqual(["limit"]),
    );
  });

  it("filters by class with the quick chips and from the phone filter sheet", async () => {
    const calls = stubApi(api);
    renderEvents();
    await screen.findByRole("list", { name: "Events" });
    const chips = screen.getByRole("group", { name: "Quick class filter" });
    fireEvent.click(within(chips).getByRole("button", { name: "Person" }));
    await waitFor(() => expect(trackCalls(calls).at(-1)?.searchParams.get("class")).toBe("person"));
    expect(within(chips).getByRole("button", { name: "Person" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    // Phones: the fields live in a sheet behind "Filters", whose badge counts active filters.
    const toggle = screen.getByRole("button", { name: /^Filters/ });
    expect(toggle.textContent).toBe("Filters1");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(toggle);
    const sheet = await screen.findByRole("dialog", { name: "Filters" });
    fireEvent.change(within(sheet).getByLabelText("Length"), { target: { value: "30" } });
    await waitFor(() =>
      expect(trackCalls(calls).at(-1)?.searchParams.get("minDurationMs")).toBe("30000"),
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Clear filters" }));
    await waitFor(() =>
      expect([...(trackCalls(calls).at(-1)?.searchParams.keys() ?? [])]).toEqual(["limit"]),
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("explains an impossible date range without asking the server", async () => {
    const calls = stubApi(api);
    renderEvents({ from: "2026-12-03", to: "2026-12-01" });
    expect(await screen.findByText(/end date is before the start date/)).toBeTruthy();
    expect(trackCalls(calls)).toHaveLength(0);
  });

  it("shows the detail drawer with play link and zones, and closes on Escape", async () => {
    stubApi(api);
    renderEvents();
    fireEvent.click(await screen.findByRole("button", { name: /^Details: Dog/ }));
    // The drawer is a Sheet (bottom sheet on phones): a dialog named by its heading.
    const drawer = await screen.findByRole("dialog", { name: "Dog · Front garden" });
    await within(drawer).findByRole("heading", { name: "Dog · Front garden" });
    const play = within(drawer).getByRole("link", { name: /^Play from/ });
    expect(play.getAttribute("href")).toContain(`t=${EVENT_T0 - 5000}`);
    expect(within(drawer).getByText(/Lawn: .* to still inside/)).toBeTruthy();
    expect(within(drawer).getByText("Left the view")).toBeTruthy();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");

    fireEvent.keyDown(document.activeElement ?? drawer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("reports a failed track list", async () => {
    stubApi((url) => (url.pathname === "/api/cameras" ? api(url) : undefined));
    renderEvents();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load events/);
  });
});
