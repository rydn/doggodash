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
import { type ReactNode, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HealthPage } from "../src/pages/health/index.js";
import { SettingsPage } from "../src/pages/settings/index.js";
import { StoragePage } from "../src/pages/storage/index.js";
import { TimelinePage } from "../src/pages/timeline/index.js";
import type { PlaybackPlayerProps } from "../src/pages/timeline/PlaybackPlayer.js";
import { localDayBounds, localDayKey } from "../src/pages/timeline/timeline-math.js";
import {
  FIXTURE_T0,
  notificationFixture,
  settingsFixture,
  storageFixture,
  systemStatusFixture,
  timelineFixture,
} from "./admin-fixtures.js";
import { cameraFixture, fetchStub } from "./fixtures.js";

// No media in jsdom: the player is a marker that exposes its props to the test.
// `seeks` records each new seek request with the segments the player had at that moment.
const player: {
  props: PlaybackPlayerProps | null;
  seeks: { ms: number; segments: number }[];
} = { props: null, seeks: [] };
vi.mock("../src/pages/timeline/PlaybackPlayer.js", () => ({
  PlaybackPlayer: (props: PlaybackPlayerProps) => {
    const prev = player.props?.seek;
    if (props.seek && (props.seek.ms !== prev?.ms || props.seek.seq !== prev?.seq)) {
      player.seeks.push({ ms: props.seek.ms, segments: props.segments.length });
    }
    player.props = props;
    return <div data-testid="player">{props.seek ? String(props.seek.ms) : "none"}</div>;
  },
}));

beforeAll(() => {
  window.scrollTo = () => undefined;
  // jsdom has no canvas; the scrubber draws nothing but still handles input.
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  player.props = null;
  player.seeks = [];
});

function renderPage(Page: () => ReactNode) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Page });
  const login = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    component: () => <p>login</p>,
  });
  const camera = createRoute({
    getParentRoute: () => rootRoute,
    path: "/camera/$cameraId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, login, camera]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

const cameras = [
  cameraFixture({ id: "fake-1", name: "Front garden" }),
  cameraFixture({ id: "fake-2", name: "Back garden" }),
];

describe("StoragePage", () => {
  it("renders the gauge, per-camera usage, projection and daily bars", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/storage": { body: storageFixture() },
        "GET /api/storage/daily": {
          body: [{ day: new Date().toISOString().slice(0, 10), cameraId: "fake-1", bytes: 20e9 }],
        },
        "GET /api/cameras": { body: cameras },
      }).fetch,
    );
    renderPage(StoragePage);
    const meter = await screen.findByRole("meter", { name: "Volume used" });
    expect(meter.getAttribute("value")).toBe("75");
    expect(screen.getByText(/250 GB free of 1.0 TB \(75% used\)/)).toBeTruthy();
    expect(screen.getByText("4 days")).toBeTruthy();
    expect(screen.getByText(/deleted 12 segments, freed 3.0 GB/)).toBeTruthy();
    expect(await screen.findAllByText("Front garden")).not.toHaveLength(0);
    expect(screen.getByText("28.4")).toBeTruthy();
    // Phones show each camera row as a card labelled from data-label.
    expect(screen.getByText("28.4").getAttribute("data-label")).toBe("GB/day (7 d)");
    const chart = await screen.findByRole("img", { name: "Bytes recorded per day" });
    expect(chart.querySelectorAll("g")).toHaveLength(30);
  });

  it("warns when the volume is missing", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/storage": {
          body: storageFixture({
            volume: { path: "/v", mounted: false, totalBytes: null, freeBytes: null },
            projectedDaysLeft: null,
          }),
        },
        "GET /api/storage/daily": { body: [] },
        "GET /api/cameras": { body: cameras },
      }).fetch,
    );
    renderPage(StoragePage);
    expect((await screen.findByRole("alert")).textContent).toMatch(/not mounted/);
    expect(screen.getByText("not enough data yet")).toBeTruthy();
  });
});

describe("HealthPage", () => {
  it("shows processes with their output, stream strips and notifications", async () => {
    const now = Date.now();
    const minute = Math.floor(now / 60_000) * 60_000 - 60_000;
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/system/status": { body: systemStatusFixture() },
        "GET /api/cameras": { body: [cameras[0]] },
        "GET /api/health/streams": {
          body: [{ minuteMs: minute, kind: "main", state: "degraded", kbps: 900, fps: 10 }],
        },
        "GET /api/notifications": { body: [notificationFixture()] },
      }).fetch,
    );
    renderPage(HealthPage);
    expect(await screen.findByText("recorder:fake-1")).toBeTruthy();
    expect(screen.getByText("backoff")).toBeTruthy();
    expect(screen.getByText("code 1")).toBeTruthy();
    expect(screen.getByText(/Connection refused/)).toBeTruthy();
    expect(screen.getByText("1.10.0")).toBeTruthy();
    const strip = await screen.findByRole("img", { name: "Front garden main stream health" });
    expect(strip.querySelector('[data-state="degraded"]')).not.toBeNull();
    expect(await screen.findByText("Fake 1 is offline")).toBeTruthy();
    expect(screen.getByText(/Not sent after 2 attempts: ntfy unreachable/)).toBeTruthy();
  });
});

describe("SettingsPage", () => {
  it("saves only the changed settings and sends a test notification", async () => {
    const stub = fetchStub({
      "GET /api/settings": { body: settingsFixture() },
      "PATCH /api/settings": { body: settingsFixture({ retentionDays: 7 }) },
      "POST /api/notify/test": { status: 204 },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderPage(SettingsPage);
    const retention = await screen.findByLabelText("Keep footage for (days)");
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByText("No changes")).toBeTruthy();
    fireEvent.change(retention, { target: { value: "7" } });
    expect(save.disabled).toBe(false);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(save);
    await waitFor(() => expect(stub.calls.some((c) => c.init.method === "PATCH")).toBe(true));
    const patch = stub.calls.find((c) => c.init.method === "PATCH");
    expect(JSON.parse(String(patch?.init.body))).toEqual({ retentionDays: 7 });
    expect(((patch?.init.headers ?? {}) as Record<string, string>)["X-DoggoDash"]).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Send test notification" }));
    expect(await screen.findByText("Test notification sent.")).toBeTruthy();
  });

  it("checks the new password before sending it", async () => {
    const stub = fetchStub({
      "GET /api/settings": { body: settingsFixture() },
      "POST /api/auth/password": { status: 204 },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderPage(SettingsPage);
    fireEvent.change(await screen.findByLabelText("Current password"), {
      target: { value: "old password" },
    });
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "a new long password" },
    });
    fireEvent.change(screen.getByLabelText("Repeat new password"), {
      target: { value: "different" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/do not match/);
    expect(stub.calls.some((c) => c.url === "/api/auth/password")).toBe(false);

    fireEvent.change(screen.getByLabelText("Repeat new password"), {
      target: { value: "a new long password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/Password changed/)).toBeTruthy();
    const call = stub.calls.find((c) => c.url === "/api/auth/password");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      currentPassword: "old password",
      newPassword: "a new long password",
    });
  });
});

/** The timeline under a deep link that a button changes while the page stays mounted. */
function LinkedTimeline({ first, next }: { first: number; next: number }) {
  const [linkT, setLinkT] = useState(first);
  return (
    <>
      <button type="button" onClick={() => setLinkT(next)}>
        Next link
      </button>
      <TimelinePage cameraId="fake-1" t={linkT} />
    </>
  );
}

describe("TimelinePage", () => {
  const t = FIXTURE_T0;
  const bounds = localDayBounds(localDayKey(t));

  function stubTimeline(extra: Parameters<typeof fetchStub>[0] = {}) {
    const stub = fetchStub({
      "GET /api/cameras/fake-1": { body: cameras[0] },
      "GET /api/recordings/fake-1/timeline": { body: timelineFixture(bounds.startMs) },
      "GET /api/recordings/fake-1/days": {
        body: [{ day: localDayKey(t), bytes: 1e9, recordedMs: 240_000 }],
      },
      ...extra,
    });
    vi.stubGlobal("fetch", stub.fetch);
    return stub;
  }

  it("loads the day around t and seeks the player to t", async () => {
    const stub = stubTimeline();
    renderPage(() => <TimelinePage cameraId="fake-1" t={t} />);
    expect(await screen.findByRole("heading", { name: "Front garden recordings" })).toBeTruthy();
    expect(screen.getByTestId("player").textContent).toBe(String(t));
    const timelineCall = stub.calls.find((c) =>
      c.url.startsWith("/api/recordings/fake-1/timeline"),
    );
    expect(timelineCall?.url).toBe(
      `/api/recordings/fake-1/timeline?from=${bounds.startMs}&to=${bounds.endMs}`,
    );
    await waitFor(() => expect(player.props?.segments).toHaveLength(4));
    expect(player.props?.bounds).toEqual(bounds);
  });

  it("seeks a deep link only once the day's segments are loaded, and again for a new link", async () => {
    stubTimeline();
    const later = t + 60_000;
    renderPage(() => <LinkedTimeline first={t} next={later} />);
    await waitFor(() => expect(player.seeks).toHaveLength(1));
    // Seeking with no segments found nothing to play and was never retried (the Play bug).
    expect(player.seeks[0]).toEqual({ ms: t, segments: 4 });
    fireEvent.click(screen.getByRole("button", { name: "Next link" }));
    await waitFor(() => expect(player.seeks).toHaveLength(2));
    expect(player.seeks[1]).toEqual({ ms: later, segments: 4 });
  });

  it("steps 10 s and seeks on keyboard scrubbing", async () => {
    stubTimeline();
    renderPage(() => <TimelinePage cameraId="fake-1" t={t} />);
    fireEvent.click(await screen.findByRole("button", { name: "+10 s" }));
    expect(screen.getByTestId("player").textContent).toBe(String(t + 10_000));
    fireEvent.click(screen.getByRole("button", { name: "-10 s" }));
    fireEvent.click(screen.getByRole("button", { name: "-10 s" }));
    expect(screen.getByTestId("player").textContent).toBe(String(t - 10_000));
    fireEvent.keyDown(screen.getByRole("slider", { name: "Timeline" }), { key: "ArrowRight" });
    expect(screen.getByTestId("player").textContent).toBe(String(t - 10_000 + 60_000));
  });

  it("exports a clip between two marks and offers the download", async () => {
    const stub = stubTimeline({
      "POST /api/clips": { status: 202, body: { clipId: "clip_abc123" } },
      "GET /api/clips/clip_abc123": {
        body: { clipId: "clip_abc123", state: "done", bytes: 4_200_000 },
      },
    });
    renderPage(() => <TimelinePage cameraId="fake-1" t={t} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark start" }));
    act(() => player.props?.onTime(t + 90_000));
    fireEvent.click(screen.getByRole("button", { name: "Mark end" }));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    const link = (await screen.findByRole("link", { name: "Download clip" })) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/api/clips/clip_abc123/file");
    const post = stub.calls.find((c) => c.init.method === "POST");
    expect(JSON.parse(String(post?.init.body))).toEqual({
      cameraId: "fake-1",
      fromMs: t,
      toMs: t + 90_000,
    });
  });

  it("says when nothing was recorded", async () => {
    stubTimeline({ "GET /api/recordings/fake-1/timeline": { body: { segments: [], gaps: [] } } });
    renderPage(() => <TimelinePage cameraId="fake-1" />);
    expect(await screen.findByText("Nothing recorded on this day.")).toBeTruthy();
    expect(screen.getByText("Pick a time on the timeline to play.")).toBeTruthy();
  });
});
