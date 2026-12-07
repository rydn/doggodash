// Retention UI (phase 6 T6): the profile editor in settings and the tiers report on the storage
// page, against fixtures parsed with the shared schemas.
import {
  defaultRetentionSettings,
  type RetentionResponse,
  type RetentionSettings,
  retentionResponseSchema,
  type StorageTiers,
  storageTiersSchema,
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
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "../src/pages/settings/index.js";
import {
  describeProfile,
  isTodaysBehaviour,
  retentionPatch,
  retentionProblem,
} from "../src/pages/settings/RetentionFields.js";
import { formatProjection, StoragePage, tierBytes } from "../src/pages/storage/index.js";
import { FIXTURE_T0, settingsFixture, storageFixture } from "./admin-fixtures.js";
import { cameraFixture, fetchStub } from "./fixtures.js";

beforeAll(() => {
  window.scrollTo = () => undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPage(Page: () => ReactNode) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Page });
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

const cameras = [
  cameraFixture({ id: "fake-1", name: "Front garden" }),
  cameraFixture({ id: "fake-2", name: "Back garden" }),
];

function retentionFixture(overrides: Partial<RetentionResponse> = {}): RetentionResponse {
  return retentionResponseSchema.parse({
    settings: defaultRetentionSettings(14),
    custom: false,
    retentionDays: 14,
    eventRetentionDays: 90,
    protectBarkFootage: true,
    ...overrides,
  });
}

function tiersFixture(): StorageTiers {
  const usage = (bytes: number[]) =>
    ["quiet", "motion", "active", "dog", "pinned"].map((tier, i) => ({
      tier,
      bytes: bytes[i] ?? 0,
      segments: Math.round((bytes[i] ?? 0) / 1e8),
    }));
  return storageTiersSchema.parse({
    computedMs: FIXTURE_T0,
    cameras: [
      {
        cameraId: "fake-1",
        profile: { continuousDays: 3, mode: "motion", modeDays: 30 },
        tiers: usage([100e9, 200e9, 50e9, 40e9, 10e9]),
        byAge: [],
        unsummarised: { bytes: 2e9, segments: 7 },
        bytesPerDay7d: 28e9,
        projectedDays: 23.7,
      },
      {
        cameraId: "fake-2",
        profile: { continuousDays: 14, mode: "all", modeDays: 14 },
        tiers: usage([0, 0, 0, 0, 0]),
        byAge: [],
        unsummarised: { bytes: 0, segments: 0 },
        bytesPerDay7d: null,
        projectedDays: null,
      },
    ],
    guard: { reachedTier: "motion", atMs: FIXTURE_T0 },
  });
}

function settingsRoutes(retention: RetentionResponse, saved?: RetentionResponse) {
  return fetchStub({
    "GET /api/settings": { body: settingsFixture() },
    "GET /api/cameras": { body: cameras },
    "GET /api/storage/retention": { body: retention },
    "PATCH /api/storage/retention": { body: saved ?? retention },
    "PATCH /api/settings": { body: settingsFixture() },
  });
}

function patchesTo(stub: ReturnType<typeof fetchStub>, url: string): unknown[] {
  return stub.calls
    .filter((c) => c.init.method === "PATCH" && c.url === url)
    .map((c) => JSON.parse(String(c.init.body)));
}

describe("retention helpers", () => {
  const custom: RetentionSettings = {
    default: { continuousDays: 3, mode: "motion", modeDays: 30 },
    cameras: { "fake-2": { continuousDays: 7, mode: "active_objects", modeDays: 60 } },
    activeClasses: ["person", "dog", "cat"],
  };

  it("sends only what changed and null for a removed camera override", () => {
    expect(retentionPatch(null, null, 14)).toBeNull();
    expect(retentionPatch(null, defaultRetentionSettings(14), 14)).toBeNull();
    expect(retentionPatch(custom, structuredClone(custom), 14)).toBeNull();
    expect(retentionPatch(custom, { ...custom, cameras: {} }, 14)).toEqual({
      cameras: { "fake-2": null },
    });
    expect(retentionPatch(null, custom, 14)).toEqual({
      default: custom.default,
      cameras: { "fake-2": custom.cameras["fake-2"] },
    });
    expect(retentionPatch(custom, { ...custom, activeClasses: ["dog"] }, 14)).toEqual({
      activeClasses: ["dog"],
    });
  });

  it("validates like the server", () => {
    const nameOf = (id: string) => (id === "fake-2" ? "Back garden" : id);
    expect(retentionProblem(custom, 90, nameOf)).toBeNull();
    expect(retentionProblem(custom, 45, nameOf)).toMatch(/^Back garden: keep it at most 45 days/);
    expect(
      retentionProblem(
        { ...custom, default: { continuousDays: 10, mode: "motion", modeDays: 5 } },
        90,
      ),
    ).toMatch(/^All cameras: footage with movement must be kept at least as long/);
    expect(
      retentionProblem(
        { ...custom, default: { continuousDays: Number.NaN, mode: "motion", modeDays: 5 } },
        90,
      ),
    ).toMatch(/whole numbers from 1 to 3650/);
    expect(
      retentionProblem(
        { ...custom, default: { continuousDays: 1.5, mode: "motion", modeDays: 5 } },
        90,
      ),
    ).toMatch(/whole numbers/);
  });

  it("recognises today's behaviour and describes profiles", () => {
    expect(isTodaysBehaviour(defaultRetentionSettings(14), 14)).toBe(true);
    expect(isTodaysBehaviour(defaultRetentionSettings(14), 7)).toBe(false);
    expect(isTodaysBehaviour(custom, 14)).toBe(false);
    expect(describeProfile(custom.default)).toBe(
      "Keeps everything 3 days, footage with movement 30 days",
    );
    expect(describeProfile({ continuousDays: 1, mode: "all", modeDays: 1 })).toBe(
      "Keeps everything 1 day",
    );
  });
});

describe("SettingsPage retention", () => {
  it("follows today's behaviour until a mode is chosen, then saves the profile", async () => {
    const stub = settingsRoutes(retentionFixture());
    vi.stubGlobal("fetch", stub.fetch);
    renderPage(SettingsPage);
    const card = await screen.findByRole("region", { name: "Footage retention" });
    expect(await within(card).findByText(/Following today's behaviour/)).toBeTruthy();
    expect(
      within(card).getByText(/Dog footage and barking is always kept for 90 days/),
    ).toBeTruthy();
    const keep = within(card).getByRole("button", { name: "Keep today's behaviour" });
    expect((keep as HTMLButtonElement).disabled).toBe(true);

    const all = within(card).getByRole("group", { name: "All cameras" });
    fireEvent.click(within(all).getByRole("radio", { name: "Motion" }));
    expect(within(card).getByText(/These rules replace/)).toBeTruthy();
    fireEvent.change(within(all).getByLabelText("Keep everything for (days)"), {
      target: { value: "3" },
    });
    fireEvent.change(within(all).getByLabelText(/Then keep footage with movement until/), {
      target: { value: "120" },
    });
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/All cameras: keep it at most 90 days/);

    fireEvent.change(within(all).getByLabelText(/Then keep footage with movement until/), {
      target: { value: "30" },
    });
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(patchesTo(stub, "/api/storage/retention")).toHaveLength(1));
    expect(patchesTo(stub, "/api/storage/retention")[0]).toEqual({
      default: { continuousDays: 3, mode: "motion", modeDays: 30 },
    });
    expect(patchesTo(stub, "/api/settings")).toHaveLength(0);
  });

  it("adds and removes per-camera rules and resets to today's behaviour", async () => {
    const saved = retentionFixture({
      custom: true,
      settings: {
        default: { continuousDays: 3, mode: "motion", modeDays: 30 },
        cameras: { "fake-1": { continuousDays: 7, mode: "active_objects", modeDays: 60 } },
        activeClasses: ["person", "dog", "cat"],
      },
    });
    const stub = settingsRoutes(saved);
    vi.stubGlobal("fetch", stub.fetch);
    renderPage(SettingsPage);
    const card = await screen.findByRole("region", { name: "Footage retention" });
    const front = await within(card).findByRole("group", { name: "Front garden" });
    expect(
      within(front).getByRole("radio", { name: "Active objects" }).getAttribute("aria-checked"),
    ).toBe("true");
    // Active classes appear because a profile keeps active objects.
    expect(within(card).getByRole("group", { name: "Active objects are moving" })).toBeTruthy();

    fireEvent.click(within(card).getByLabelText("Own rules for Back garden"));
    const back = within(card).getByRole("group", { name: "Back garden" });
    fireEvent.click(within(back).getByRole("radio", { name: "Everything" }));
    fireEvent.change(within(back).getByLabelText("Keep everything for (days)"), {
      target: { value: "10" },
    });
    fireEvent.click(within(card).getByLabelText("Own rules for Front garden"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patchesTo(stub, "/api/storage/retention")).toHaveLength(1));
    expect(patchesTo(stub, "/api/storage/retention")[0]).toEqual({
      cameras: {
        "fake-1": null,
        "fake-2": { continuousDays: 10, mode: "all", modeDays: 10 },
      },
    });

    // Reset brings back today's behaviour (everything retentionDays, no overrides).
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    fireEvent.click(within(card).getByRole("button", { name: "Keep today's behaviour" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patchesTo(stub, "/api/storage/retention")).toHaveLength(2));
    expect(patchesTo(stub, "/api/storage/retention")[1]).toEqual({
      default: { continuousDays: 14, mode: "all", modeDays: 14 },
      cameras: { "fake-1": null },
    });
  });

  it("saves the settings before the retention rules they bound", async () => {
    const stub = settingsRoutes(retentionFixture());
    vi.stubGlobal("fetch", stub.fetch);
    renderPage(SettingsPage);
    const card = await screen.findByRole("region", { name: "Footage retention" });
    fireEvent.change(await screen.findByLabelText("Keep that footage for (days)"), {
      target: { value: "200" },
    });
    const all = within(card).getByRole("group", { name: "All cameras" });
    fireEvent.click(within(all).getByRole("radio", { name: "Active objects" }));
    fireEvent.change(within(all).getByLabelText(/Then keep footage with a moving person/), {
      target: { value: "150" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patchesTo(stub, "/api/storage/retention")).toHaveLength(1));
    const order = stub.calls.filter((c) => c.init.method === "PATCH").map((c) => c.url);
    expect(order).toEqual(["/api/settings", "/api/storage/retention"]);
  });
});

describe("StoragePage tiers", () => {
  it("shows footage by tier, the estimate, the guard tier and the backlog", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/storage": {
          body: storageFixture({
            summariserBacklog: 7,
            lastRetentionRun: {
              atMs: FIXTURE_T0,
              deletedSegments: 12,
              freedBytes: 3e9,
              guardTier: "quiet",
            },
          }),
        },
        "GET /api/storage/daily": { body: [] },
        "GET /api/storage/tiers": { body: tiersFixture() },
        "GET /api/cameras": { body: cameras },
      }).fetch,
    );
    renderPage(StoragePage);
    const card = await screen.findByRole("region", { name: "Footage by tier" });
    const table = await within(card).findByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Kept for (estimate)" })).toBeTruthy();
    const motion = within(table).getByText("200 GB");
    expect(motion.getAttribute("data-label")).toBe("Motion");
    expect(within(table).getByText("about 23 days")).toBeTruthy();
    expect(
      within(table).getByText("Keeps everything 3 days, footage with movement 30 days"),
    ).toBeTruthy();
    expect(within(table).getByText("not enough data yet")).toBeTruthy();
    expect(within(card).getByText(/Low disk space last deleted motion footage/)).toBeTruthy();
    expect(within(card).getByText(/7 recent segments are not sorted yet/)).toBeTruthy();
    expect(screen.getByText("7 segments")).toBeTruthy();
    expect(screen.getByText(/low disk space reached quiet footage/)).toBeTruthy();
  });

  it("formats tier bytes and projections", () => {
    const c = tiersFixture().cameras[0];
    expect(c && tierBytes(c)).toEqual([100e9, 200e9, 50e9, 40e9, 10e9]);
    expect(formatProjection(null)).toBe("not enough data yet");
    expect(formatProjection(1.9)).toBe("about 1 day");
  });
});
