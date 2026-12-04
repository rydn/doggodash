// Dogs page (/dogs): empty state, add/edit/archive/reorder dogs, gallery warnings and the
// tuning sweep; and the phase 4 routes in the router.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DogsPage } from "../src/pages/dogs/index.js";
import { createAppRouter } from "../src/router.js";
import { settingsFixture } from "./admin-fixtures.js";
import { DOG_A, DOG_B, dogFixture, galleryFixture, tuningFixture } from "./crop-fixtures.js";
import { fetchStub } from "./fixtures.js";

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
    ...overrides,
  };
}

function renderPage(stubRoutes: Routes) {
  const stub = fetchStub(stubRoutes);
  vi.stubGlobal("fetch", stub.fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DogsPage />
    </QueryClientProvider>,
  );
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

  it("lists the dogs with their keys, gallery counts and warnings", async () => {
    renderPage(routes());
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0]?.textContent)).toEqual(["1", "2"]);
    expect(within(rows[0] as HTMLElement).getByText("Dog A")).toBeTruthy();
    expect(
      await within(rows[0] as HTMLElement).findByText(
        "No night crops yet - night tracks stay unknown",
      ),
    ).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("0.65")).toBeTruthy();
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

    const rowB = screen.getByText("Dog B").closest("tr") as HTMLElement;
    fireEvent.click(within(rowB).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(rowB).getByLabelText("Name"), { target: { value: "Dog C" } });
    fireEvent.click(within(rowB).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls)[2]).toEqual(["PATCH", "/api/dogs/2", { name: "Dog C" }]);

    const rowA = screen.getByText("Dog A").closest("tr") as HTMLElement;
    fireEvent.click(within(rowA).getByRole("button", { name: "Archive" }));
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
});
