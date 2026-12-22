// Phase 2 web: the zone editor (camera page, Analytics tab), the camera's detection settings, the
// health page's analytics card and the settings page's analytics section, against fixture
// responses (the server routes are built in parallel).
import type { CameraSummary } from "@doggodash/shared/api";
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
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CameraPage,
  detectionDraft,
  detectionPatch,
  draftOverrides,
} from "../src/pages/camera/CameraPage.js";
import { ZoneEditor } from "../src/pages/camera/ZoneEditor.js";
import { describeEp, describeModelEp, mainStateText } from "../src/pages/health/AnalyticsCard.js";
import { HealthPage } from "../src/pages/health/index.js";
import { SettingsPage } from "../src/pages/settings/index.js";
import { notificationFixture, settingsFixture, systemStatusFixture } from "./admin-fixtures.js";
import {
  analyticsStatusFixture,
  detectionFixture,
  LAWN_POSITION,
  poseEntryFixture,
  zoneFixture,
} from "./analytics-fixtures.js";
import { cameraFixture, fetchStub, ptzStateFixture } from "./fixtures.js";

// No WebSockets in unit tests: the player is replaced by a marker element.
vi.mock("../src/components/live/LivePlayer.js", () => ({
  LivePlayer: ({ cameraId, kind }: { cameraId: string; kind: string }) => (
    <div data-testid="player">{`${cameraId}/${kind}`}</div>
  ),
}));

beforeAll(() => {
  window.scrollTo = () => undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Routes = Parameters<typeof fetchStub>[0];

function stub(routes: Routes) {
  const s = fetchStub(routes);
  vi.stubGlobal("fetch", s.fetch);
  return s;
}

const bodyOf = (s: ReturnType<typeof fetchStub>, method: string, url: string) => {
  const call = s.calls.find((c) => c.init.method === method && c.url === url);
  return call ? JSON.parse(String(call.init.body)) : undefined;
};

function renderWithClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function renderPage(Page: () => ReactNode) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Page });
  const timeline = createRoute({
    getParentRoute: () => rootRoute,
    path: "/timeline/$cameraId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, timeline]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/** The SVG is 640x360 on screen, like the fixture's sub stream, so clientX/Y = frame pixels. */
function layOut(svg: Element) {
  (svg as SVGSVGElement).getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360, x: 0, y: 0 }) as DOMRect;
}

const camera = cameraFixture({ id: "fake-1", name: "Front garden" });
const lawnZone = zoneFixture({ id: 1, presetId: 1, name: "Lawn" });
const otherPresetZone = zoneFixture({ id: 2, presetId: 2, name: "Gate" });

function ptzRoutes(overrides: Routes = {}): Routes {
  return {
    "GET /api/cameras/fake-1/ptz": { body: ptzStateFixture({ position: LAWN_POSITION }) },
    "GET /api/cameras/fake-1/pose-log": { body: [poseEntryFixture()] },
    "GET /api/cameras/fake-1/zones": { body: [lawnZone, otherPresetZone] },
    ...overrides,
  };
}

describe("ZoneEditor on a PTZ camera", () => {
  it("shows the zones of the preset the camera rests on over its snapshot", async () => {
    const s = stub(ptzRoutes());
    renderWithClient(<ZoneEditor camera={camera} />);
    expect(await screen.findByText("Lawn", { selector: "strong" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Edit Lawn" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit Gate" })).toBeNull();
    expect(screen.getByText("1 zone belongs to other presets.")).toBeTruthy();
    const svg = screen.getByRole("group", { name: "Zone outline" });
    expect(svg.getAttribute("viewBox")).toBe("0 0 640 360");
    const drawn = svg.querySelector('[data-zone-id="1"]');
    expect(drawn?.getAttribute("points")).toBe("64,180 576,180 576,342 64,342");
    expect(svg.querySelector('[data-zone-id="2"]')).toBeNull();
    const img = screen.getByRole("img", { name: "Current view of Front garden" });
    expect(img.getAttribute("src")).toMatch(/^\/api\/live\/fake-1\/snapshot\.jpg\?v=\d+-0$/);
    fireEvent.click(screen.getByRole("button", { name: "Refresh picture" }));
    expect(img.getAttribute("src")).toMatch(/-1$/);
    expect(s.calls.every((c) => (c.init.method ?? "GET") === "GET")).toBe(true);
  });

  it("creates a zone from the starting rectangle moved with the keyboard", async () => {
    const created = zoneFixture({
      id: 3,
      name: "Gate",
      polygon: [
        [0.3, 0.25],
        [0.75, 0.25],
        [0.75, 0.75],
        [0.25, 0.75],
      ],
    });
    const s = stub(ptzRoutes({ "POST /api/cameras/fake-1/zones": { status: 201, body: created } }));
    renderWithClient(<ZoneEditor camera={camera} />);
    fireEvent.click(await screen.findByRole("button", { name: "New zone" }));
    const create = screen.getByRole("button", { name: "Create zone" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText("Give the zone a name.")).toBeTruthy();

    expect(screen.getByText(/4 of at most 32 corners, 25\.0% of the picture/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  Gate " } });
    const corner = screen.getByRole("button", { name: "Corner 1" });
    fireEvent.focus(corner);
    fireEvent.keyDown(corner, { key: "ArrowRight", shiftKey: true });
    expect(create.disabled).toBe(false);
    fireEvent.click(create);

    await waitFor(() => expect(bodyOf(s, "POST", "/api/cameras/fake-1/zones")).toBeDefined());
    expect(bodyOf(s, "POST", "/api/cameras/fake-1/zones")).toEqual({
      presetId: 1,
      name: "Gate",
      kind: "include",
      polygon: [
        [0.3, 0.25],
        [0.75, 0.25],
        [0.75, 0.75],
        [0.25, 0.75],
      ],
      inertia: 3,
      classes: null,
      enabled: true,
    });
    // Back to the list; the zones are fetched again (GET, POST, GET).
    expect(await screen.findByRole("button", { name: "New zone" })).toBeTruthy();
    await waitFor(() =>
      expect(s.calls.filter((c) => c.url === "/api/cameras/fake-1/zones")).toHaveLength(3),
    );
  });

  it("draws a new outline by clicking and closes it on the first corner", async () => {
    const s = stub(
      ptzRoutes({
        "POST /api/cameras/fake-1/zones": { status: 201, body: zoneFixture({ id: 4 }) },
      }),
    );
    renderWithClient(<ZoneEditor camera={camera} />);
    fireEvent.click(await screen.findByRole("button", { name: "New zone" }));
    fireEvent.click(screen.getByRole("button", { name: "Redraw outline" }));
    const svg = screen.getByRole("group", { name: "Zone outline" });
    layOut(svg);
    expect(screen.getByText(/0 of at most 32 corners/)).toBeTruthy();
    fireEvent.click(svg, { clientX: 64, clientY: 36 });
    fireEvent.click(svg, { clientX: 320, clientY: 36 });
    // While drawing a 2-corner outline cannot be finished.
    expect(
      (screen.getByRole("button", { name: "Finish outline" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(svg, { clientX: 320, clientY: 180 });
    fireEvent.click(svg, { clientX: 400, clientY: 300 });
    fireEvent.click(screen.getByRole("button", { name: "Undo point" }));
    // Clicking near the first corner closes the outline.
    fireEvent.click(svg, { clientX: 66, clientY: 38 });
    expect(screen.queryByRole("button", { name: "Finish outline" })).toBeNull();
    expect(screen.getByRole("button", { name: "Redraw outline" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bed" } });
    fireEvent.click(screen.getByLabelText(/Ignore area/));
    fireEvent.click(screen.getByLabelText("Applies to every detected class"));
    const appliesTo = screen.getByRole("group", { name: "Applies to" });
    fireEvent.click(within(appliesTo).getByLabelText("People"));
    fireEvent.click(within(appliesTo).getByLabelText("Birds"));
    fireEvent.click(screen.getByRole("button", { name: "Create zone" }));

    await waitFor(() => expect(bodyOf(s, "POST", "/api/cameras/fake-1/zones")).toBeDefined());
    expect(bodyOf(s, "POST", "/api/cameras/fake-1/zones")).toMatchObject({
      name: "Bed",
      kind: "exclude",
      classes: ["dog", "cat"],
      polygon: [
        [0.1, 0.1],
        [0.5, 0.1],
        [0.5, 0.5],
      ],
    });
  });

  it("refuses crossing edges", async () => {
    stub(ptzRoutes());
    renderWithClient(<ZoneEditor camera={camera} />);
    fireEvent.click(await screen.findByRole("button", { name: "New zone" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bow" } });
    fireEvent.click(screen.getByRole("button", { name: "Redraw outline" }));
    const svg = screen.getByRole("group", { name: "Zone outline" });
    layOut(svg);
    for (const [x, y] of [
      [100, 100],
      [300, 300],
      [300, 100],
      [100, 300],
    ] as const) {
      fireEvent.click(svg, { clientX: x, clientY: y });
    }
    fireEvent.click(screen.getByRole("button", { name: "Finish outline" }));
    expect(screen.getByText("The edges of the zone must not cross.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Create zone" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("edits a zone by dragging corners and saves only what changed", async () => {
    const s = stub(
      ptzRoutes({
        "PATCH /api/cameras/fake-1/zones/1": { body: zoneFixture({ kind: "exclude" }) },
      }),
    );
    renderWithClient(<ZoneEditor camera={camera} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Lawn" }));
    const save = screen.getByRole("button", { name: "Save zone" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const svg = screen.getByRole("group", { name: "Zone outline" });
    layOut(svg);
    // The zone being edited is drawn as the draft, not as a saved zone.
    expect(svg.querySelector('[data-zone-id="1"]')).toBeNull();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Corner 1" }), { pointerId: 1 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 32, clientY: 162 });
    fireEvent.pointerUp(svg, { pointerId: 1 });
    // Moves after the drag ended change nothing.
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 600, clientY: 10 });
    // Dragging an edge's midpoint adds a corner there.
    const midpoints = screen.getAllByTestId("zone-midpoint");
    expect(midpoints).toHaveLength(4);
    fireEvent.pointerDown(midpoints[2] as Element, { pointerId: 2 });
    fireEvent.pointerMove(svg, { pointerId: 2, clientX: 320, clientY: 356 });
    fireEvent.pointerUp(svg, { pointerId: 2 });
    expect(screen.getAllByRole("button", { name: /^Corner \d$/ })).toHaveLength(5);
    // ...and Delete removes the selected corner again.
    fireEvent.keyDown(screen.getByRole("button", { name: "Corner 4" }), { key: "Delete" });
    expect(screen.getAllByRole("button", { name: /^Corner \d$/ })).toHaveLength(4);

    fireEvent.click(save);
    await waitFor(() => expect(bodyOf(s, "PATCH", "/api/cameras/fake-1/zones/1")).toBeDefined());
    expect(bodyOf(s, "PATCH", "/api/cameras/fake-1/zones/1")).toEqual({
      polygon: [
        [0.05, 0.45],
        [0.9, 0.5],
        [0.9, 0.95],
        [0.1, 0.95],
      ],
    });
  });

  it("soft-deletes a zone after confirming", async () => {
    const s = stub(ptzRoutes({ "DELETE /api/cameras/fake-1/zones/1": { status: 204 } }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderWithClient(<ZoneEditor camera={camera} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Lawn" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete zone" }));
    expect(confirm).toHaveBeenCalledWith('Delete zone "Lawn"?');
    await waitFor(() =>
      expect(
        s.calls.some((c) => c.init.method === "DELETE" && c.url === "/api/cameras/fake-1/zones/1"),
      ).toBe(true),
    );
    expect(await screen.findByRole("button", { name: "New zone" })).toBeTruthy();
  });

  it("refuses to edit off-preset and offers the presets", async () => {
    const s = stub(
      ptzRoutes({
        "GET /api/cameras/fake-1/pose-log": { body: [poseEntryFixture({ presetId: null })] },
        "POST /api/cameras/fake-1/ptz/presets/1/goto": { status: 202 },
      }),
    );
    renderWithClient(<ZoneEditor camera={camera} />);
    expect(await screen.findByText("Go to a preset first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New zone" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Zone outline" })).toBeNull();
    expect(s.calls.some((c) => c.url.startsWith("/api/cameras/fake-1/zones"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Go to Lawn" }));
    await waitFor(() =>
      expect(s.calls.some((c) => c.url === "/api/cameras/fake-1/ptz/presets/1/goto")).toBe(true),
    );
  });

  it("refuses while the camera moves", async () => {
    stub(ptzRoutes({ "GET /api/cameras/fake-1/ptz": { body: ptzStateFixture({ moving: true }) } }));
    renderWithClient(<ZoneEditor camera={camera} />);
    expect(await screen.findByText(/The camera is moving/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New zone" })).toBeNull();
  });
});

describe("ZoneEditor on a camera without PTZ", () => {
  it("edits zones that apply at any position (presetId null)", async () => {
    const fixed: CameraSummary = cameraFixture({ ptz: { available: false, moving: false } });
    const s = stub({
      "GET /api/cameras/fake-1/zones": { body: [zoneFixture({ presetId: null, name: "Yard" })] },
      "POST /api/cameras/fake-1/zones": { status: 201, body: zoneFixture({ presetId: null }) },
    });
    renderWithClient(<ZoneEditor camera={fixed} />);
    expect(await screen.findByText("Zones apply at any position of this camera.")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Edit Yard" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New zone" }));
    expect(screen.getByText(/Ignore areas also apply to the small-dog search/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Porch" } });
    fireEvent.click(screen.getByRole("button", { name: "Create zone" }));
    await waitFor(() => expect(bodyOf(s, "POST", "/api/cameras/fake-1/zones")).toBeDefined());
    expect(bodyOf(s, "POST", "/api/cameras/fake-1/zones")).toMatchObject({
      presetId: null,
      name: "Porch",
    });
    expect(s.calls.some((c) => c.url.includes("/ptz") || c.url.includes("pose-log"))).toBe(false);
  });
});

describe("CameraPage analytics tab", () => {
  it("round-trips the small-dog rates through the draft (0 is off, not empty)", () => {
    const current = detectionFixture({ overrides: { tileFps: 0, cropFps: 5 } });
    const draft = detectionDraft(current);
    expect(draft.rates).toEqual({ tileFps: "0", cropFps: "5" });
    expect(draftOverrides(draft)).toEqual({ tileFps: 0, cropFps: 5 });
    expect(detectionPatch(current, draft)).toBeNull();
    const back = { ...draft, rates: { tileFps: "", cropFps: "5" } };
    expect(detectionPatch(current, back)).toEqual({ overrides: { cropFps: 5 } });
  });

  it("swaps the live player for the zone editor and saves detection settings", async () => {
    const s = stub({
      ...ptzRoutes(),
      "GET /api/cameras/fake-1": { body: camera },
      "GET /api/cameras/fake-1/detection": { body: detectionFixture() },
      "PATCH /api/cameras/fake-1/detection": {
        body: detectionFixture({
          enabled: false,
          overrides: { minScore: 0.6, minArea: 0.001, tileFps: 0, cropFps: 2.5 },
        }),
      },
      "GET /api/settings": { body: settingsFixture() },
    });
    renderPage(() => <CameraPage cameraId="fake-1" />);
    expect(await screen.findByTestId("player")).toBeTruthy();
    // Sound is an icon toggle under the player.
    const unmute = screen.getByRole("button", { name: "Unmute" });
    expect(unmute.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(unmute);
    expect(screen.getByRole("button", { name: "Mute" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Analytics" }));
    expect(screen.getByText(/Edit zones on a larger screen/)).toBeTruthy();
    expect(screen.queryByTestId("player")).toBeNull();
    expect(screen.getByRole("tab", { name: "Analytics" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(await screen.findByRole("button", { name: "Edit Lawn" })).toBeTruthy();

    const form = await screen.findByRole("form", { name: "Detection settings" });
    const save = within(form).getByRole("button", { name: "Save detection" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    // Placeholders show the global values the empty fields fall back to.
    await waitFor(() =>
      expect(
        within(form).getByLabelText("Score to start a track (0-1)").getAttribute("placeholder"),
      ).toBe("global 0.5"),
    );
    expect(
      within(form).getByLabelText("Smallest box (% of frame)").getAttribute("placeholder"),
    ).toBe("global 0.04");
    const listen = within(form).getByLabelText(
      /Listen for barks on this camera/,
    ) as HTMLSelectElement;
    expect(listen.disabled).toBe(false);
    expect(within(form).queryByText(/Bark detection follows the detection switch/)).toBeNull();
    fireEvent.click(within(form).getByLabelText("Detect animals and people on this camera"));
    // Bark detection follows the camera's detection switch: off disables the control.
    expect(listen.disabled).toBe(true);
    expect(within(form).getByText(/Bark detection follows the detection switch/)).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Score to start a track (0-1)"), {
      target: { value: "0.6" },
    });
    fireEvent.change(within(form).getByLabelText("Smallest box (% of frame)"), {
      target: { value: "0.1" },
    });
    const tiles = within(form).getByLabelText(
      "Small-dog search (main stream tiles per second)",
    ) as HTMLSelectElement;
    expect(tiles.value).toBe("");
    expect([...tiles.options].map((o) => o.textContent)).toEqual([
      "Server setting",
      "Off",
      "0.5 per second",
      "1 per second",
      "2 per second",
    ]);
    fireEvent.change(tiles, { target: { value: "0" } });
    fireEvent.change(
      within(form).getByLabelText("Small-dog follow (main stream crops per second)"),
      {
        target: { value: "2.5" },
      },
    );
    fireEvent.click(save);
    await waitFor(() => expect(bodyOf(s, "PATCH", "/api/cameras/fake-1/detection")).toBeDefined());
    expect(bodyOf(s, "PATCH", "/api/cameras/fake-1/detection")).toEqual({
      enabled: false,
      overrides: { minScore: 0.6, minArea: 0.001, tileFps: 0, cropFps: 2.5 },
    });
    expect(await within(form).findByText("Saved.")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Live" }));
    expect(screen.getByTestId("player").textContent).toBe("fake-1/main");
  });
});

describe("HealthPage analytics card", () => {
  const base: Routes = {
    "GET /api/system/status": { body: systemStatusFixture() },
    "GET /api/cameras": {
      body: [camera, cameraFixture({ id: "fake-2", name: "Back garden" })],
    },
    "GET /api/health/streams": { body: [] },
    "GET /api/notifications": { body: [notificationFixture()] },
  };

  it("shows the daemon, execution provider, model and per-camera health", async () => {
    stub({ ...base, "GET /api/analytics/status": { body: analyticsStatusFixture() } });
    renderPage(HealthPage);
    const card = await screen.findByRole("region", { name: "Analytics" });
    expect(await within(card).findByText("running")).toBeTruthy();
    expect(within(card).getByText("CPU (CoreML compiling)")).toBeTruthy();
    expect(within(card).getByText(/0\.1\.0, protocol 1/)).toBeTruthy();
    expect(within(card).getByText(`rfdetr-n (384 px, sha256 ${"ab".repeat(6)}…)`)).toBeTruthy();
    expect(within(card).getByText("412 MB")).toBeTruthy();
    expect(within(card).getByText(/2\.0 MB, oldest .*, 0 position updates dropped/)).toBeTruthy();
    const table = within(card).getByRole("table", { name: "Analytics per camera" });
    const rows = within(table).getAllByRole("row");
    expect(within(rows[1] as HTMLElement).getByText("Front garden")).toBeTruthy();
    // Camera state and main stream pass state.
    expect(within(rows[1] as HTMLElement).getAllByText("analysing")).toHaveLength(2);
    expect(within(rows[1] as HTMLElement).getByText("10.0 / 5.0 fps")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("3 / 1")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("21 ms / 39 ms")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("87%")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("Back garden")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("paused (talk)")).toBeTruthy();
    // The main stream (small-dog) pass.
    expect(
      within(table).getByRole("columnheader", { name: "Small-dog pass (main stream)" }),
    ).toBeTruthy();
    const main = within(rows[1] as HTMLElement);
    expect(main.getByText("1.0 tiles/s, 4.8 crops/s, 5.8 inferences/s")).toBeTruthy();
    expect(
      main.getByText("2 tile passes skipped, 0 stale frames, 1 static object ignored"),
    ).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("not reported")).toBeTruthy();
  });

  it("labels a gated or failing main stream pass", async () => {
    const status = analyticsStatusFixture();
    const [first] = status.cameras;
    if (!first?.health?.main) throw new Error("fixture lacks main health");
    const gated = {
      ...first,
      health: { ...first.health, main: { ...first.health.main, state: "gated" as const } },
    };
    const failing = {
      ...first,
      cameraId: "fake-2",
      health: {
        ...first.health,
        main: { ...first.health.main, state: "stream_error" as const, reason: "rtsp 404" },
      },
    };
    stub({
      ...base,
      "GET /api/analytics/status": {
        body: analyticsStatusFixture({ cameras: [gated, failing] }),
      },
    });
    renderPage(HealthPage);
    const card = await screen.findByRole("region", { name: "Analytics" });
    const table = await within(card).findByRole("table", { name: "Analytics per camera" });
    const rows = within(table).getAllByRole("row");
    const gatedRow = within(rows[1] as HTMLElement);
    expect(gatedRow.getByText("waiting for recording")).toBeTruthy();
    expect(gatedRow.queryByText(/tiles\/s/)).toBeNull();
    const failingRow = within(rows[2] as HTMLElement);
    expect(failingRow.getByText("stream error (rtsp 404)").getAttribute("data-tone")).toBe("warn");
    expect(failingRow.getByText(/tiles\/s/)).toBeTruthy();
  });

  it("explains a degraded daemon and survives a missing route", async () => {
    stub({
      ...base,
      "GET /api/analytics/status": {
        body: analyticsStatusFixture({
          state: "degraded",
          detail: "model file missing",
          daemon: null,
          ep: null,
          model: null,
          rssBytes: null,
          spool: null,
          lastHealthMs: null,
          cameras: [],
        }),
      },
    });
    renderPage(HealthPage);
    const card = await screen.findByRole("region", { name: "Analytics" });
    expect(await within(card).findByText("degraded")).toBeTruthy();
    expect(within(card).getByText("model file missing")).toBeTruthy();
    expect(within(card).getByText("not connected")).toBeTruthy();
    expect(within(card).queryByRole("table")).toBeNull();
    cleanup();

    stub({ ...base, "GET /api/analytics/status": { status: 501 } });
    renderPage(HealthPage);
    expect(
      await screen.findByText(/Could not load analytics status/, undefined, { timeout: 2000 }),
    ).toBeTruthy();
    // The rest of the page still renders.
    expect(await screen.findByText("recorder:fake-1")).toBeTruthy();
  });
});

describe("HealthPage identity embedder", () => {
  it("shows the embedder state, model and counters", async () => {
    stub({
      "GET /api/system/status": { body: systemStatusFixture() },
      "GET /api/cameras": { body: [camera] },
      "GET /api/health/streams": { body: [] },
      "GET /api/notifications": { body: [] },
      "GET /api/analytics/status": {
        body: analyticsStatusFixture({
          embed: {
            state: "ready",
            reason: null,
            model: "dinov2-s:0123456789ab",
            postureHead: true,
            inferP50Ms: 21.4,
            inferP95Ms: 38.9,
            queued: 2,
            embedded: 120,
            dropped: 1,
            cropWriteErrors: 0,
          },
        }),
      },
    });
    renderPage(HealthPage);
    const card = await screen.findByRole("region", { name: "Analytics" });
    expect(await within(card).findByText("dinov2-s:0123456789ab, posture head")).toBeTruthy();
    expect(
      within(card).getByText(
        "p50 21 ms / p95 39 ms, 2 queued, 120 embedded, 1 job dropped, 0 crop write errors",
      ),
    ).toBeTruthy();
    expect(within(card).getByText("ready")).toBeTruthy();
  });

  it("explains a missing model", async () => {
    stub({
      "GET /api/system/status": { body: systemStatusFixture() },
      "GET /api/cameras": { body: [camera] },
      "GET /api/health/streams": { body: [] },
      "GET /api/notifications": { body: [] },
      "GET /api/analytics/status": {
        body: analyticsStatusFixture({
          embed: {
            state: "no_model",
            reason: "model file missing",
            model: null,
            postureHead: false,
            inferP50Ms: null,
            inferP95Ms: null,
            queued: 0,
            embedded: 0,
            dropped: 0,
            cropWriteErrors: 0,
          },
        }),
      },
    });
    renderPage(HealthPage);
    const card = await screen.findByRole("region", { name: "Analytics" });
    expect(await within(card).findByText("no identity model (model file missing)")).toBeTruthy();
  });
});

describe("SettingsPage identity section", () => {
  it("saves only the changed identity settings", async () => {
    const s = stub({
      "GET /api/settings": { body: settingsFixture() },
      "PATCH /api/settings": { body: settingsFixture() },
    });
    renderPage(SettingsPage);
    const minScore = await screen.findByLabelText("Minimum similarity for a vote (0-1)");
    expect((screen.getByLabelText("Shortest play (s)") as HTMLInputElement).value).toBe("4");
    fireEvent.change(minScore, { target: { value: "0.6" } });
    fireEvent.change(screen.getByLabelText("Shortest play (s)"), { target: { value: "6" } });
    fireEvent.change(screen.getByLabelText("Most embeddings per track"), {
      target: { value: "12" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodyOf(s, "PATCH", "/api/settings")).toBeDefined());
    expect(bodyOf(s, "PATCH", "/api/settings")).toEqual({
      analytics: { identity: { minScore: 0.6, minPlayMs: 6000, embed: { maxPerTrack: 12 } } },
    });
  });

  it("blocks saving when running does not start above walking", async () => {
    stub({ "GET /api/settings": { body: settingsFixture() } });
    renderPage(SettingsPage);
    fireEvent.change(await screen.findByLabelText("Running from (body lengths/s)"), {
      target: { value: "0.2" },
    });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/above the walking/);
  });
});

describe("SettingsPage analytics section", () => {
  it("saves only the changed analytics settings", async () => {
    const s = stub({
      "GET /api/settings": { body: settingsFixture() },
      "PATCH /api/settings": { body: settingsFixture() },
    });
    renderPage(SettingsPage);
    const minScore = await screen.findByLabelText("Score to start a track (0-1)");
    expect((screen.getByLabelText("Smallest box (% of frame)") as HTMLInputElement).value).toBe(
      "0.04",
    );
    expect((screen.getByLabelText("Largest box (% of frame)") as HTMLInputElement).value).toBe(
      "60",
    );
    const detect = screen.getByRole("group", { name: "Detect" });
    const protect = screen.getByRole("group", { name: "Keep footage with these for longer" });
    expect((within(protect).getByLabelText("Dogs") as HTMLInputElement).checked).toBe(true);
    expect((within(protect).getByLabelText("People") as HTMLInputElement).checked).toBe(false);

    fireEvent.change(minScore, { target: { value: "0.6" } });
    fireEvent.click(within(detect).getByLabelText("Birds"));
    fireEvent.click(within(protect).getByLabelText("Cats"));
    fireEvent.change(screen.getByLabelText("Smallest box (% of frame)"), {
      target: { value: "0.1" },
    });
    fireEvent.change(screen.getByLabelText("Keep that footage for (days)"), {
      target: { value: "120" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodyOf(s, "PATCH", "/api/settings")).toBeDefined());
    expect(bodyOf(s, "PATCH", "/api/settings")).toEqual({
      analytics: {
        classes: ["dog", "cat", "person"],
        protectedClasses: ["dog", "cat"],
        minScore: 0.6,
        minArea: 0.001,
        eventRetentionDays: 120,
      },
    });
  });

  it("blocks saving without any class or with an inverted box range", async () => {
    stub({ "GET /api/settings": { body: settingsFixture() } });
    renderPage(SettingsPage);
    const detect = await screen.findByRole("group", { name: "Detect" });
    for (const label of ["Dogs", "Cats", "People", "Birds"]) {
      fireEvent.click(within(detect).getByLabelText(label));
    }
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/at least one kind/);
    fireEvent.click(within(detect).getByLabelText("Dogs"));
    fireEvent.change(screen.getByLabelText("Smallest box (% of frame)"), {
      target: { value: "70" },
    });
    expect(save.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/smallest box must be smaller/);
  });
});

describe("mainStateText", () => {
  const main = {
    state: "cpu_ep",
    reason: null,
    fpsIn: 0,
    tilePassesPerS: 0,
    cropsPerS: 0,
    inferPerS: 0,
    tilePassesSkipped: 0,
    staleFrames: 0,
    staticMasked: 0,
  } as const;

  const cpu = { active: "cpu", coreml: "off", cuda: "off", error: null } as const;

  it("warns while CoreML or CUDA may still arrive, not when there is none (CPU only)", () => {
    expect(mainStateText(main, { ...cpu, coreml: "compiling" })).toEqual({
      text: "waiting for CoreML",
      tone: "warn",
    });
    expect(mainStateText(main, { ...cpu, coreml: "failed" })).toEqual({
      text: "off (CoreML failed)",
      tone: "warn",
    });
    expect(mainStateText(main, cpu)).toEqual({
      text: "off (needs CoreML or CUDA)",
      tone: "muted",
    });
    expect(mainStateText(main).tone).toBe("warn");
  });

  it("waits for CUDA while it builds and warns when it failed", () => {
    expect(mainStateText(main, { ...cpu, cuda: "building" })).toEqual({
      text: "waiting for CUDA",
      tone: "warn",
    });
    expect(mainStateText(main, { ...cpu, cuda: "failed", error: "no device" })).toEqual({
      text: "off (CUDA failed)",
      tone: "warn",
    });
  });
});

describe("describeEp", () => {
  const cpu = { active: "cpu", coreml: "off", cuda: "off", error: null } as const;

  it("labels CUDA and CoreML, and says why the CPU runs instead", () => {
    expect(describeEp(null)).toBe("-");
    expect(describeEp({ ...cpu, active: "cuda", cuda: "ready" })).toBe("CUDA");
    expect(describeEp({ ...cpu, active: "coreml", coreml: "ready" })).toBe("CoreML");
    expect(describeEp({ ...cpu, cuda: "building" })).toBe("CPU (CUDA starting)");
    expect(describeEp({ ...cpu, cuda: "failed", error: "CUDA: no CUDA-capable device" })).toBe(
      "CPU (CUDA failed: CUDA: no CUDA-capable device)",
    );
    expect(describeEp({ ...cpu, coreml: "compiling" })).toBe("CPU (CoreML compiling)");
    expect(describeEp(cpu)).toBe("CPU");
    expect(describeEp({ ...cpu, active: "none", error: "model hash mismatch" })).toBe(
      "none (model hash mismatch)",
    );
  });

  it("labels where a model loaded once runs", () => {
    expect(describeModelEp(undefined)).toBe("");
    expect(describeModelEp({ active: "cuda", error: null })).toBe("on CUDA");
    expect(describeModelEp({ active: "cpu", error: "CUDA: out of memory" })).toBe(
      "on CPU (CUDA: out of memory)",
    );
  });
});
