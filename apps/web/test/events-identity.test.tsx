// Identity on the events page: the dog filter, the chip on each dog row, and the identity block
// of the drawer (correction, crop strip, blind mode).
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
import { EVENT_T0, trackDetailFixture, trackFixture } from "./events-fixtures.js";
import { cameraFixture } from "./fixtures.js";
import { DOGS, trackIdentityFixture } from "./identity-fixtures.js";

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = { status?: number; body?: unknown } | undefined;
interface Call {
  method: string;
  url: URL;
  body: unknown;
}

function stubApi(handler: (call: Call) => Reply): Call[] {
  const calls: Call[] = [];
  const stub = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const reply = handler(call);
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

const biscuitTrack = trackFixture({
  id: 3,
  startMs: EVENT_T0,
  identity: { status: "dog", dogId: 1, corrected: false },
});
const strayTrack = trackFixture({
  id: 4,
  startMs: EVENT_T0 - 60_000,
  identity: { status: "not_ours", dogId: null, corrected: true },
});

function api(over: (call: Call) => Reply = () => undefined) {
  return (call: Call): Reply => {
    const custom = over(call);
    if (custom) return custom;
    switch (call.url.pathname) {
      case "/api/cameras":
        return { body: [cameraFixture({ id: "fake-1", name: "Front garden" })] };
      case "/api/dogs":
        return { body: { dogs: DOGS } };
      case "/api/analytics/tracks":
        return { body: { tracks: [biscuitTrack, strayTrack], nextCursor: null } };
      case "/api/analytics/tracks/3":
        return { body: trackDetailFixture({ id: 3, startMs: EVENT_T0, maxSpeed: 1.4 }) };
      case "/api/identity/tracks/3":
        return { body: trackIdentityFixture() };
      case "/api/activity/segments":
        return {
          body: [
            {
              id: 1,
              trackId: 3,
              cameraId: "fake-1",
              dogId: 1,
              startMs: EVENT_T0,
              endMs: EVENT_T0 + 60_000,
              state: "walking",
              posture: null,
              meanSpeed: 0.5,
            },
          ],
        };
      case "/api/activity/interactions":
        return { body: [] };
      default:
        return undefined;
    }
  };
}

describe("events list identity", () => {
  it("shows the dog's name and colour on each dog row", async () => {
    stubApi(api());
    renderEvents();
    const list = await screen.findByRole("list", { name: "Events" });
    await waitFor(() => expect(within(list).getByText("Dog A")).toBeTruthy());
    expect(within(list).getByText("Not our dog")).toBeTruthy();
    expect(within(list).getByText(/corrected/)).toBeTruthy();
  });

  it("filters by dog and by not ours through the tracks query", async () => {
    const calls = stubApi(api());
    renderEvents();
    await screen.findByRole("list", { name: "Events" });
    const select = (await screen.findByLabelText("Dog")) as HTMLSelectElement;
    await waitFor(() => expect(within(select).getByText("Dog B")).toBeTruthy());
    fireEvent.change(select, { target: { value: "2" } });
    await waitFor(() =>
      expect(
        calls
          .filter((c) => c.url.pathname === "/api/analytics/tracks")
          .at(-1)
          ?.url.searchParams.get("dogId"),
      ).toBe("2"),
    );
    fireEvent.change(select, { target: { value: "not_ours" } });
    await waitFor(() => {
      const last = calls.filter((c) => c.url.pathname === "/api/analytics/tracks").at(-1);
      expect(last?.url.searchParams.get("identity")).toBe("not_ours");
      expect(last?.url.searchParams.has("dogId")).toBe(false);
    });
  });
});

describe("event drawer identity block", () => {
  it("shows the auto result and the crop votes, and corrects the track", async () => {
    const calls = stubApi(
      api((c) =>
        c.method === "PUT" && c.url.pathname === "/api/identity/tracks/3/correction"
          ? {
              body: trackIdentityFixture({
                correction: { kind: "dog", dogId: 2, correctedMs: EVENT_T0 },
                effective: { status: "dog", dogId: 2 },
              }),
            }
          : undefined,
      ),
    );
    renderEvents({ track: 3 });
    const block = await screen.findByRole("region", { name: "Identity" });
    await within(block).findByText(/Automatic: Dog A \(83 %\)/);
    expect(within(block).getByText(/Vote: Dog A/)).toBeTruthy();
    expect(within(block).getByText(/Top speed 1\.4/)).toBeTruthy();

    fireEvent.change(within(block).getByLabelText("Correct to"), { target: { value: "dog:2" } });
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.url.pathname).toBe("/api/identity/tracks/3/correction");
    expect(put?.body).toEqual({ kind: "dog", dogId: 2 });
  });

  it("labels a crop from the strip", async () => {
    const calls = stubApi(
      api((c) =>
        c.method === "PUT" && c.url.pathname === "/api/identity/crops/201/label"
          ? { status: 500, body: { error: { code: "x", message: "nope" } } }
          : undefined,
      ),
    );
    renderEvents({ track: 3 });
    fireEvent.click(await screen.findByRole("button", { name: "Label crop 201 as Dog B" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ identity: "dog", dogId: 2 });
  });

  it("hides the automatic result and the crop votes when opened from the blind review", async () => {
    stubApi(api());
    renderEvents({ track: 3, blind: true });
    const block = await screen.findByRole("region", { name: "Identity" });
    await within(block).findByText(/automatic result is hidden/);
    expect(within(block).queryByText(/Automatic:/)).toBeNull();
    expect(within(block).queryByText(/Vote:/)).toBeNull();
  });

  it("hides the model's guess chip in blind mode unless the track is corrected", async () => {
    stubApi(api());
    renderEvents({ track: 3, blind: true });
    const block = await screen.findByRole("region", { name: "Identity" });
    await within(block).findByText("hidden (blind review)");
    const chip = block.querySelector("[data-identity]");
    expect(chip?.textContent).toBe("hidden (blind review)");
  });

  it("shows the corrected identity in blind mode", async () => {
    stubApi(
      api((c) =>
        c.url.pathname === "/api/identity/tracks/3"
          ? {
              body: trackIdentityFixture({
                correction: { kind: "dog", dogId: 2, correctedMs: EVENT_T0 },
                effective: { status: "dog", dogId: 2 },
              }),
            }
          : undefined,
      ),
    );
    renderEvents({ track: 3, blind: true });
    const block = await screen.findByRole("region", { name: "Identity" });
    await waitFor(() =>
      expect(block.querySelector("[data-identity=dog]")?.textContent).toMatch(/Dog B/),
    );
    expect(within(block).queryByText("hidden (blind review)")).toBeNull();
  });

  it("shows the identity block for a cat-class track (dog and cat share an identity group)", async () => {
    stubApi(
      api((c) =>
        c.url.pathname === "/api/analytics/tracks/3"
          ? { body: trackDetailFixture({ id: 3, startMs: EVENT_T0, class: "cat" }) }
          : undefined,
      ),
    );
    renderEvents({ track: 3 });
    const block = await screen.findByRole("region", { name: "Identity" });
    expect(await within(block).findByLabelText("Correct to")).toBeTruthy();
  });
});
