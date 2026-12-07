// Dogs hub (/dogs): the tagging call to action, empty state, add/edit/archive/reorder dogs (cards,
// edit sheet), gallery warnings and the tuning sweep; and the routes in the router.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DogsPage } from "../src/pages/dogs/index.js";
import { createAppRouter } from "../src/router.js";
import { settingsFixture } from "./admin-fixtures.js";
import { DOG_A, DOG_B, dogFixture, galleryFixture, tuningFixture } from "./crop-fixtures.js";
import { trackFixture } from "./events-fixtures.js";
import { fetchStub } from "./fixtures.js";
import { type RouterHarness, routerHarness } from "./router-harness.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Routes = Parameters<typeof fetchStub>[0];

function routes(overrides: Routes = {}): Routes {
  return {
    "GET /api/dogs": { body: { dogs: [DOG_A, DOG_B] } },
    "GET /api/identity/gallery": { body: galleryFixture() },
    "GET /api/settings": { body: settingsFixture() },
    "GET /api/identity/tuning": { body: tuningFixture() },
    "PATCH /api/dogs/1": { body: DOG_A },
    "PATCH /api/dogs/2": { body: DOG_B },
    "PATCH /api/settings": { body: settingsFixture() },
    "GET /api/analytics/tracks": {
      body: { tracks: [trackFixture({ id: 1 }), trackFixture({ id: 2 })], nextCursor: null },
    },
    ...overrides,
  };
}

let harness: RouterHarness | undefined;

function renderPage(stubRoutes: Routes) {
  const stub = fetchStub(stubRoutes);
  vi.stubGlobal("fetch", stub.fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  harness = routerHarness(<DogsPage />);
  render(<QueryClientProvider client={client}>{harness.element}</QueryClientProvider>);
  return stub.calls;
}

const writes = (calls: ReturnType<typeof renderPage>) =>
  calls
    .filter((c) => c.init.method && c.init.method !== "GET")
    .map((c) => [c.init.method, c.url, JSON.parse(String(c.init.body ?? "null"))]);

describe("DogsPage", () => {
  it("explains the flow when there are no dogs and adds one with the next preset colour", async () => {
    const calls = renderPage(
      routes({
        "GET /api/dogs": { body: { dogs: [] } },
        "POST /api/dogs": { status: 201, body: DOG_A },
      }),
    );
    expect(await screen.findByText("Teach DoggoDash your dogs")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: " Dog A " } });
    fireEvent.click(screen.getByRole("button", { name: "Add dog" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual(["POST", "/api/dogs", { name: "Dog A", color: "#e4572e" }]);
  });

  it("says when the name is taken", async () => {
    renderPage(
      routes({
        "POST /api/dogs": {
          status: 409,
          body: { error: { code: "duplicate_name", message: "taken" } },
        },
      }),
    );
    const add = await screen.findByRole("region", { name: "Add a dog" });
    fireEvent.change(within(add).getByLabelText("Name"), { target: { value: "Dog A" } });
    fireEvent.click(within(add).getByLabelText("#9c27b0"));
    fireEvent.click(within(add).getByRole("button", { name: "Add dog" }));
    expect(await screen.findByText("A dog with that name already exists.")).toBeTruthy();
  });

  it("links to the tagging queue with the queue count", async () => {
    const calls = renderPage(routes());
    const cta = await screen.findByRole("region", { name: "Tag dogs" });
    const link = await within(cta).findByRole("link", { name: "Tag 2 dogs" });
    expect(link.getAttribute("href")).toBe("/dogs/tag");
    const count = calls.find((c) => c.url.startsWith("/api/analytics/tracks"));
    expect(count?.url).toContain("identity=unknown");
    // A router link: the shell (undo, toasts, SSE, cache) survives the navigation.
    fireEvent.click(link);
    await waitFor(() => expect(harness?.history.location.pathname).toBe("/dogs/tag"));
  });

  it("says all caught up when no dog track waits", async () => {
    renderPage(routes({ "GET /api/analytics/tracks": { body: { tracks: [], nextCursor: null } } }));
    const cta = await screen.findByRole("region", { name: "Tag dogs" });
    expect(await within(cta).findByText(/All caught up/)).toBeTruthy();
    expect(within(cta).getByRole("link", { name: "Open the queue" })).toBeTruthy();
  });

  it("lists the dogs as cards with their keys, gallery counts and warnings", async () => {
    renderPage(routes());
    const list = await screen.findByRole("list", { name: "Your dogs" });
    const cards = within(list).getAllByRole("listitem");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["Dog A", "Dog B"]);
    expect(
      cards.map((c) => within(c as HTMLElement).getByTitle("Labelling key").textContent),
    ).toEqual(["Key 1", "Key 2"]);
    expect(
      await within(cards[0] as HTMLElement).findByText(
        "No night crops yet - night tracks stay unknown",
      ),
    ).toBeTruthy();
    expect(within(cards[1] as HTMLElement).getByText("0.65")).toBeTruthy();
    const gallery = screen.getByRole("region", { name: "Gallery" });
    expect(within(gallery).getByText("dinov2-s-test")).toBeTruthy();
    expect(within(gallery).getByText("3 day, 1 IR crops")).toBeTruthy();
    expect(
      within(gallery).getByText(
        "The night (IR) gallery is not complete yet: night tracks stay unknown.",
      ),
    ).toBeTruthy();
  });

  it("reorders, renames and archives dogs", async () => {
    const calls = renderPage(routes());
    fireEvent.click(await screen.findByRole("button", { name: "Move Dog A down" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)).toEqual([
      ["PATCH", "/api/dogs/2", { sortOrder: 0 }],
      ["PATCH", "/api/dogs/1", { sortOrder: 1 }],
    ]);

    const cardB = screen.getByRole("listitem", { name: "Dog B" });
    fireEvent.click(within(cardB).getByRole("button", { name: "Edit" }));
    const sheetB = await screen.findByRole("dialog", { name: "Edit Dog B" });
    fireEvent.change(within(sheetB).getByLabelText("Name"), { target: { value: "Dog C" } });
    fireEvent.click(within(sheetB).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls)[2]).toEqual(["PATCH", "/api/dogs/2", { name: "Dog C" }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const cardA = screen.getByRole("listitem", { name: "Dog A" });
    fireEvent.click(within(cardA).getByRole("button", { name: "Edit" }));
    const sheetA = await screen.findByRole("dialog", { name: "Edit Dog A" });
    fireEvent.click(within(sheetA).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(4));
    expect(writes(calls)[3]).toEqual(["PATCH", "/api/dogs/1", { archived: true }]);
  });

  it("restores archived dogs", async () => {
    const calls = renderPage(
      routes({
        "GET /api/dogs": {
          body: { dogs: [DOG_A, dogFixture({ id: 2, name: "Dog B", archived: true })] },
        },
      }),
    );
    const archived = await screen.findByRole("region", { name: "Archived dogs" });
    fireEvent.click(within(archived).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual(["PATCH", "/api/dogs/2", { archived: false }]);
  });

  it("runs the tuning sweep on request and applies the best thresholds", async () => {
    const calls = renderPage(routes());
    const panel = await screen.findByRole("region", { name: "Threshold tuning" });
    expect(calls.some((c) => c.url.startsWith("/api/identity/tuning"))).toBe(false);
    fireEvent.click(within(panel).getByRole("button", { name: "Run the sweep" }));
    expect(await within(panel).findByText("20 corrected tracks")).toBeTruthy();
    expect(within(panel).getAllByRole("button", { name: "Use these thresholds" })).toHaveLength(1);
    fireEvent.click(within(panel).getByRole("button", { name: "Use these thresholds" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual([
      "PATCH",
      "/api/settings",
      { analytics: { identity: { minScore: 0.5, minMargin: 0.1 } } },
    ]);
    expect(await within(panel).findByText("Thresholds saved.")).toBeTruthy();
  });
});

describe("router", () => {
  it("registers the dogs, labelling and review pages", () => {
    const router = createAppRouter(new QueryClient());
    const paths = Object.keys(router.routesByPath);
    expect(paths).toEqual(expect.arrayContaining(["/dogs", "/identity/label", "/identity/review"]));
  });

  it("registers the home, live, tagging and barks pages of the mobile shell", () => {
    const router = createAppRouter(new QueryClient());
    const paths = Object.keys(router.routesByPath);
    expect(paths).toEqual(
      expect.arrayContaining(["/", "/live", "/dogs/tag", "/barks", "/barks/review"]),
    );
  });
});
