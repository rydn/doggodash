// Timeline page wiring of the analytics markers (fixture responses; the player is replaced).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TimelinePage } from "../src/pages/timeline/index.js";
import type { PlaybackPlayerProps } from "../src/pages/timeline/PlaybackPlayer.js";
import { PLAYBACK_AUDIO_KEY } from "../src/pages/timeline/PlayerControls.js";
import { formatClock, localDayBounds } from "../src/pages/timeline/timeline-math.js";
import { markersFixture } from "./events-fixtures.js";
import { cameraFixture, fetchStub } from "./fixtures.js";

const player: { props: PlaybackPlayerProps | null } = { props: null };
vi.mock("../src/pages/timeline/PlaybackPlayer.js", () => ({
  PlaybackPlayer: (props: PlaybackPlayerProps) => {
    player.props = props;
    return <div data-testid="player" />;
  },
}));

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  player.props = null;
  localStorage.clear();
});

const DAY = localDayBounds("2026-12-03");
const local = (h: number, m = 0) => new Date(2026, 11, 3, h, m, 0).getTime();

function renderTimeline(t: number) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <TimelinePage cameraId="fake-1" t={t} />,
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

const base = {
  "GET /api/cameras/fake-1": { body: cameraFixture() },
  "GET /api/recordings/fake-1/timeline": { body: { segments: [], gaps: [] } },
  "GET /api/recordings/fake-1/days": { body: [] },
};

describe("TimelinePage markers", () => {
  it("steps through the day's events a few seconds before each start", async () => {
    const stub = fetchStub({
      ...base,
      "GET /api/analytics/cameras/fake-1/markers": {
        body: markersFixture({
          tracks: [
            { id: 1, class: "dog", startMs: local(13), endMs: local(13, 2) },
            { id: 2, class: "person", startMs: local(15), endMs: local(15, 1) },
          ],
          coverage: [{ startMs: DAY.startMs, endMs: DAY.endMs, state: "analysing" }],
        }),
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderTimeline(local(12));

    const next = await screen.findByRole("button", { name: "Next event" });
    const prev = screen.getByRole("button", { name: "Previous event" });
    await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
    expect((prev as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(next);
    expect(screen.getByText(formatClock(local(13) - 5000))).toBeTruthy();
    fireEvent.click(next);
    expect(screen.getByText(formatClock(local(15) - 5000))).toBeTruthy();
    expect((next as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(prev);
    expect(screen.getByText(formatClock(local(13) - 5000))).toBeTruthy();

    const legend = screen.getByRole("list", { name: "Legend" });
    expect(legend.textContent).toContain("Dog");
    expect(legend.textContent).toContain("Person");
    expect(legend.textContent).toContain("Not analysed");

    const markerCall = stub.calls.find((c) => c.url.includes("/markers"));
    const query = new URL(markerCall?.url ?? "", "http://localhost").searchParams;
    expect(query.get("from")).toBe(String(DAY.startMs));
    expect(query.get("to")).toBe(String(DAY.endMs));
    expect(screen.getByRole("link", { name: "Events" }).getAttribute("href")).toContain(
      "/events?camera=fake-1",
    );
  });

  it("keeps the timeline usable when markers cannot be loaded", async () => {
    vi.stubGlobal("fetch", fetchStub(base).fetch);
    renderTimeline(local(12));
    expect(await screen.findByText(/Events could not be loaded/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Next event" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("gives the player its overlay controls with the remembered audio setting", async () => {
    localStorage.setItem(PLAYBACK_AUDIO_KEY, JSON.stringify({ muted: true, volume: 0.4 }));
    vi.stubGlobal("fetch", fetchStub(base).fetch);
    renderTimeline(local(12));
    await screen.findByTestId("player");
    expect(player.props).toMatchObject({ controls: true, muted: true, volume: 0.4, rate: 1 });
    act(() => player.props?.onStep?.(10_000));
    expect(player.props?.seek?.ms).toBe(local(12) + 10_000);
    act(() => player.props?.onRateChange?.(2));
    expect(player.props?.rate).toBe(2);
    act(() => player.props?.onMutedChange?.(false));
    expect(player.props?.muted).toBe(false);
    expect(JSON.parse(localStorage.getItem(PLAYBACK_AUDIO_KEY) ?? "null")).toEqual({
      muted: false,
      volume: 0.4,
    });
  });
});
