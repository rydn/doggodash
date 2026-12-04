// Identity review page against fixture responses, and the pure key mapping.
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentityReviewPage } from "../src/pages/identity-review/index.js";
import { reviewKeyAction } from "../src/pages/identity-review/review-math.js";
import { cameraFixture } from "./fixtures.js";
import {
  DOGS,
  evaluationFixture,
  reviewFixture,
  spanFixture,
  trackIdentityFixture,
} from "./identity-fixtures.js";

window.scrollTo = () => undefined;
Element.prototype.scrollIntoView = () => undefined;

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

function renderPage() {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: IdentityReviewPage,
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

function baseApi(over: (call: Call) => Reply = () => undefined) {
  return (call: Call): Reply => {
    const custom = over(call);
    if (custom) return custom;
    switch (call.url.pathname) {
      case "/api/cameras":
        return { body: [cameraFixture({ id: "fake-1", name: "Front garden" })] };
      case "/api/dogs":
        return { body: { dogs: DOGS } };
      case "/api/identity/spans":
        return { body: [spanFixture({ id: 5, heldOut: true })] };
      case "/api/identity/crops":
        return { body: { items: [], nextCursor: null } };
      case "/api/identity/evaluation":
        return { body: evaluationFixture() };
      default:
        return undefined;
    }
  };
}

describe("reviewKeyAction", () => {
  it("maps digits to dogs by sortOrder and the letters to the other truths", () => {
    const dogs = [
      { ...DOGS[0], id: 9, sortOrder: 1 },
      { ...DOGS[1], id: 4, sortOrder: 0 },
      { ...DOGS[1], id: 7, sortOrder: 0, archived: true },
    ] as never;
    expect(reviewKeyAction("1", dogs)).toEqual({
      kind: "truth",
      correction: { kind: "dog", dogId: 4 },
    });
    expect(reviewKeyAction("2", dogs)).toEqual({
      kind: "truth",
      correction: { kind: "dog", dogId: 9 },
    });
    expect(reviewKeyAction("3", dogs)).toBeNull();
    expect(reviewKeyAction("0", dogs)).toEqual({
      kind: "truth",
      correction: { kind: "not_ours" },
    });
    expect(reviewKeyAction("m", dogs)).toEqual({ kind: "truth", correction: { kind: "mixed" } });
    expect(reviewKeyAction("x", dogs)).toEqual({
      kind: "truth",
      correction: { kind: "not_a_dog" },
    });
    expect(reviewKeyAction("u", dogs)).toEqual({ kind: "skip" });
    expect(reviewKeyAction("Backspace", dogs)).toEqual({ kind: "clear" });
    expect(reviewKeyAction("j", dogs)).toEqual({ kind: "move", delta: 1 });
    expect(reviewKeyAction("k", dogs)).toEqual({ kind: "move", delta: -1 });
    expect(reviewKeyAction("q", dogs)).toBeNull();
  });
});

describe("IdentityReviewPage", () => {
  it("never shows the model's guess in a held-out span and writes truth with the keys", async () => {
    const heldOut = reviewFixture({ heldOut: true });
    // A leaky server must not matter: the page shows predictions only for open spans.
    const calls = stubApi(
      baseApi((c) => {
        if (c.url.pathname === "/api/identity/review") return { body: heldOut };
        if (c.method === "PUT" && c.url.pathname === "/api/identity/tracks/11/correction") {
          return { body: trackIdentityFixture({ trackId: 11 }) };
        }
        return undefined;
      }),
    );
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const list = await screen.findByRole("list", { name: "Tracks to review" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
    expect(screen.getByText(/the model's guess is hidden/)).toBeTruthy();
    expect(screen.queryByText(/Model:/)).toBeNull();
    expect(within(list).getByText(/Truth:/).textContent).toContain("Dog B");

    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.url.pathname).toBe(
        "/api/identity/tracks/11/correction",
      ),
    );
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ kind: "dog", dogId: 1 });
  });

  it("shows the model's guess in an open span", async () => {
    const open = reviewFixture({
      heldOut: false,
      items: [
        {
          trackId: 11,
          cameraId: "fake-1",
          startMs: 1_000_000,
          endMs: 1_030_000,
          crops: [],
          thumbnailUrl: null,
          truth: null,
          prediction: { status: "dog", dogId: 1, confidence: 0.8 },
        },
      ],
    });
    stubApi(
      baseApi((c) => {
        if (c.url.pathname === "/api/identity/review") return { body: open };
        if (c.url.pathname === "/api/identity/spans") {
          return { body: [spanFixture({ id: 5, heldOut: false })] };
        }
        return undefined;
      }),
    );
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    expect((await screen.findByText(/Model:/)).textContent).toContain("Dog A");
  });

  it("shows the headline accuracy against the target, a FAIL badge and the collar fallback", async () => {
    const calls = stubApi(baseApi());
    renderPage();
    const panel = await screen.findByRole("region", { name: "Evaluation" });
    expect((await within(panel).findAllByText("85 %")).length).toBeGreaterThan(0);
    expect(within(panel).getByText(/target 90 %/)).toBeTruthy();
    expect(within(panel).getByText("FAIL")).toBeTruthy();
    expect(within(panel).getByText(/collars/)).toBeTruthy();
    expect(within(panel).getByText(/1 mixed/)).toBeTruthy();
    expect(within(panel).getAllByText("Dog A").length).toBeGreaterThan(0);
    const evalCall = calls.find((c) => c.url.pathname === "/api/identity/evaluation");
    expect(evalCall?.url.searchParams.get("heldOut")).toBe("true");
    // Held-out spans cannot be exported.
    expect(
      (within(panel).getByRole("button", { name: "Export dataset" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("creates a held-out span for the last 7 days", async () => {
    const calls = stubApi(
      baseApi((c) =>
        c.method === "POST" && c.url.pathname === "/api/identity/spans"
          ? { status: 201, body: spanFixture({ id: 6 }) }
          : undefined,
      ),
    );
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Create span" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const body = calls.find((c) => c.method === "POST")?.body as {
      heldOut: boolean;
      startMs: number;
      endMs: number;
      cameraId: string | null;
    };
    expect(body.heldOut).toBe(true);
    expect(body.cameraId).toBeNull();
    expect(body.endMs - body.startMs).toBeGreaterThan(6.9 * 86_400_000);
    expect(body.endMs - body.startMs).toBeLessThan(7.1 * 86_400_000);
  });
});
