import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginPage } from "../src/pages/auth/LoginPage.js";
import { LivePage } from "../src/pages/live/LivePage.js";
import { cameraFixture, fetchStub } from "./fixtures.js";

// No WebSockets in unit tests: the player is replaced by a marker element.
vi.mock("../src/components/live/LivePlayer.js", () => ({
  LivePlayer: ({ cameraId, kind }: { cameraId: string; kind: string }) => (
    <div data-testid="player">{`${cameraId}/${kind}`}</div>
  ),
}));

// jsdom has no scrolling; the router restores scroll on navigation.
window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPage(Page: () => ReactNode) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Page });
  const login = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: Page });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, login]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

describe("LivePage", () => {
  it("renders one sub-stream tile per enabled camera with its badge", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "GET /api/cameras": {
          body: [
            cameraFixture({ id: "fake-2", name: "Back garden", sortOrder: 1 }),
            cameraFixture({ id: "fake-1", name: "Front garden", sortOrder: 0 }),
            cameraFixture({ id: "fake-3", name: "Shed", sortOrder: 2, enabled: false }),
          ],
        },
      }).fetch,
    );
    renderPage(LivePage);
    const players = await screen.findAllByTestId("player");
    expect(players.map((p) => p.textContent)).toEqual(["fake-1/sub", "fake-2/sub"]);
    expect(screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual([
      "Front garden",
      "Back garden",
      "Shed",
    ]);
    expect(screen.getByText("Camera disabled")).toBeTruthy();
    expect(screen.getAllByText("Recording")).toHaveLength(2);
  });

  it("shows an error when the camera list fails", async () => {
    vi.stubGlobal("fetch", fetchStub({}).fetch);
    renderPage(LivePage);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load cameras/);
  });
});

describe("LoginPage", () => {
  it("shows a plain message for wrong credentials", async () => {
    const stub = fetchStub({
      "POST /api/auth/login": {
        status: 401,
        body: { error: { code: "bad_credentials", message: "invalid" } },
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    renderPage(LoginPage);
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "ryan" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong password" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong username or password.");
    expect(JSON.parse(String(stub.calls[0]?.init.body))).toEqual({
      username: "ryan",
      password: "wrong password",
    });
  });
});
