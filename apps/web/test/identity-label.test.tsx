// Crop labelling page (/identity/label): keyboard labelling with optimistic updates and
// rollback, held-out refusal, whole-track labels, undo and paging, with fixture responses.
import type { Crop, CropLabel } from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELD_OUT_MESSAGE, IdentityLabelPage } from "../src/pages/identity-label/index.js";
import { settingsFixture } from "./admin-fixtures.js";
import { cropFixture, cropListFixture, DOG_A, DOG_B, galleryFixture } from "./crop-fixtures.js";
import { cameraFixture } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = { status?: number; body?: unknown };
type Handler = Reply | ((url: URL, body: unknown) => Reply);

/** A fetch stub answering "METHOD path" with a reply or a function of the URL and JSON body. */
function stubApi(routes: Record<string, Handler>) {
  const calls: { method: string; url: URL; body: unknown }[] = [];
  const stub = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const handler = routes[`${method} ${url.pathname}`];
    const reply: Reply =
      typeof handler === "function"
        ? handler(url, body)
        : (handler ?? { status: 404, body: { error: { code: "not_found", message: "x" } } });
    const status = reply.status ?? 200;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  vi.stubGlobal("fetch", stub as typeof fetch);
  return calls;
}

const CROPS = [
  cropFixture({ embeddingId: 101, trackId: 11 }),
  cropFixture({ embeddingId: 102, trackId: 11, lighting: "ir", prediction: null }),
  cropFixture({ embeddingId: 103, trackId: 12 }),
];

function labelled(crop: Crop, label: CropLabel | null): Crop {
  return { ...crop, label };
}

/** PUT answers the crop with the requested label. */
function putLabel(url: URL, body: unknown): Reply {
  const id = Number(url.pathname.split("/")[4]);
  const crop = CROPS.find((c) => c.embeddingId === id) ?? CROPS[0];
  const b = body as {
    identity: CropLabel["identity"];
    dogId?: number;
    posture?: CropLabel["posture"];
  };
  return {
    body: labelled(crop as Crop, {
      identity: b.identity,
      dogId: b.dogId ?? null,
      posture: b.posture ?? null,
    }),
  };
}

function baseRoutes(crops: Crop[] = CROPS): Record<string, Handler> {
  return {
    "GET /api/cameras": { body: [cameraFixture()] },
    "GET /api/dogs": { body: { dogs: [DOG_A, DOG_B] } },
    "GET /api/identity/gallery": { body: galleryFixture() },
    "GET /api/settings": { body: settingsFixture() },
    "GET /api/identity/crops": (url) => {
      const trackId = url.searchParams.get("trackId");
      const items = trackId ? crops.filter((c) => c.trackId === Number(trackId)) : crops;
      return { body: cropListFixture(items, trackId ? null : "next-1") };
    },
    "PUT /api/identity/crops/101/label": putLabel,
    "PUT /api/identity/crops/102/label": putLabel,
    "PUT /api/identity/crops/103/label": putLabel,
    "POST /api/identity/crops/labels": (_url, body) => ({
      body: { updated: (body as { items: unknown[] }).items.length, refused: [] },
    }),
  };
}

function renderPage(routes: Record<string, Handler>) {
  const calls = stubApi(routes);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <IdentityLabelPage />
    </QueryClientProvider>,
  );
  return calls;
}

function tile(embeddingId: number): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^Crop ${embeddingId},`) });
}

function press(key: string, init: Partial<KeyboardEventInit> = {}) {
  fireEvent.keyDown(window, { key, ...init });
}

const writes = (calls: ReturnType<typeof stubApi>) => calls.filter((c) => c.method !== "GET");

describe("IdentityLabelPage", () => {
  it("shows crops with their camera, lighting, guess and the gallery progress", async () => {
    renderPage(baseRoutes());
    await screen.findByRole("button", { name: /^Crop 101,/ });
    expect(within(tile(101)).getByText("Fake 1")).toBeTruthy();
    expect(within(tile(101)).getByText("Guess: Dog A 0.81")).toBeTruthy();
    expect(within(tile(102)).getByText("IR")).toBeTruthy();
    expect(within(tile(102)).queryByText(/Guess/)).toBeNull();
    const counters = screen.getByRole("list", { name: "Labelled this session" });
    expect(within(counters).getByText("Dog A")).toBeTruthy();
    expect(within(counters).getAllByText("Gallery day 5/3")).toHaveLength(1);
    expect(within(counters).getByText("Not our dog")).toBeTruthy();

    // Guesses can be hidden.
    fireEvent.click(screen.getByLabelText("Show guesses"));
    expect(within(tile(101)).queryByText(/Guess/)).toBeNull();
  });

  it("labels the focused crop from the keyboard, optimistically", async () => {
    const calls = renderPage(baseRoutes());
    await screen.findByRole("button", { name: /^Crop 101,/ });
    expect(tile(101).getAttribute("aria-current")).toBe("true");

    press("1", { code: "Digit1" });
    expect(within(tile(101)).getByText("Dog A")).toBeTruthy();
    press("l");
    expect(tile(102).getAttribute("aria-current")).toBe("true");
    press("0", { code: "Digit0" });
    press("y");
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls).map((c) => [c.method, c.url.pathname, c.body])).toEqual([
      ["PUT", "/api/identity/crops/101/label", { identity: "dog", dogId: 1, posture: null }],
      ["PUT", "/api/identity/crops/102/label", { identity: "not_ours", posture: null }],
      ["PUT", "/api/identity/crops/102/label", { identity: "not_ours", posture: "lying" }],
    ]);
    await waitFor(() => expect(within(tile(102)).getByText("Not our dog · lying")).toBeTruthy());
    // Session counters: one day crop of Dog A, one IR crop of not our dog.
    const counters = screen.getByRole("list", { name: "Labelled this session" });
    expect(within(counters).getByText("This session: 1 day, 0 IR")).toBeTruthy();
    expect(within(counters).getByText("This session: 0 day, 1 IR")).toBeTruthy();
  });

  it("rolls back a refused label and says why", async () => {
    renderPage({
      ...baseRoutes(),
      "PUT /api/identity/crops/101/label": {
        status: 400,
        body: { error: { code: "held_out_span", message: "held out" } },
      },
    });
    await screen.findByRole("button", { name: /^Crop 101,/ });
    press("2", { code: "Digit2" });
    expect(within(tile(101)).getByText("Dog B")).toBeTruthy();
    expect(await screen.findByText(HELD_OUT_MESSAGE)).toBeTruthy();
    expect(within(tile(101)).queryByText("Dog B")).toBeNull();
  });

  it("refuses keys on held-out crops without calling the API", async () => {
    const calls = renderPage(
      baseRoutes([cropFixture({ embeddingId: 101, heldOut: true, prediction: null })]),
    );
    await screen.findByRole("button", { name: /^Crop 101, .*held out/ });
    press("1", { code: "Digit1" });
    press("y");
    expect(screen.getByRole("status").textContent).toBe(HELD_OUT_MESSAGE);
    expect(writes(calls)).toEqual([]);
  });

  it("labels the whole track with Shift and undoes it with z", async () => {
    const calls = renderPage(baseRoutes());
    await screen.findByRole("button", { name: /^Crop 101,/ });
    press("!", { code: "Digit1", shiftKey: true });
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(calls.some((c) => c.url.searchParams.get("trackId") === "11")).toBe(true);
    expect(writes(calls)[0]?.body).toEqual({
      items: [
        { embeddingId: 101, identity: "dog", dogId: 1 },
        { embeddingId: 102, identity: "dog", dogId: 1 },
      ],
    });
    expect(await screen.findByText("Labelled 2 crops of the track.")).toBeTruthy();
    expect(within(tile(102)).getByText("Dog A")).toBeTruthy();
    expect(within(tile(103)).queryByText("Dog A")).toBeNull();

    await act(async () => press("z"));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]?.body).toEqual({
      items: [
        { embeddingId: 101, identity: null, posture: null },
        { embeddingId: 102, identity: null, posture: null },
      ],
    });
    expect(within(tile(101)).queryByText("Dog A")).toBeNull();
  });

  it("pages on with Enter only once every crop is labelled, and shows help on ?", async () => {
    const calls = renderPage(baseRoutes([cropFixture({ embeddingId: 101 })]));
    await screen.findByRole("button", { name: /^Crop 101,/ });
    press("Enter");
    expect(screen.getByRole("status").textContent).toMatch(/Label every crop first \(1 left\)/);

    press("u");
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const pageLoads = () =>
      calls.filter(
        (c) => c.url.pathname === "/api/identity/crops" && !c.url.searchParams.has("trackId"),
      ).length;
    const before = pageLoads();
    press("Enter");
    await waitFor(() => expect(pageLoads()).toBe(before + 1));

    press("?", { shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Keys" })).toBeTruthy();
    // Keys other than help are ignored while it is open.
    press("1", { code: "Digit1" });
    press("Escape");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers a button for every key", async () => {
    const calls = renderPage(baseRoutes());
    await screen.findByRole("button", { name: /^Crop 101,/ });
    fireEvent.click(tile(103));
    fireEvent.click(screen.getByRole("button", { name: "b Bad crop" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.url.pathname).toBe("/api/identity/crops/103/label");
    expect(await within(tile(103)).findByText("Bad crop")).toBeTruthy();

    // "Whole track" applies to the next identity button, then turns itself off.
    const whole = screen.getByRole("button", { name: "Whole track" });
    fireEvent.click(whole);
    expect(whole.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "2 Dog B" }));
    expect(whole.getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]?.body).toEqual({
      items: [{ embeddingId: 103, identity: "dog", dogId: 2 }],
    });
    expect(screen.getByRole("button", { name: "2 Dog B" })).toBeTruthy();
  });

  it("filters in a sheet, and ignores labelling keys while it is open", async () => {
    const calls = renderPage(baseRoutes());
    await screen.findByRole("button", { name: /^Crop 101,/ });
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const sheet = screen.getByRole("dialog", { name: "Filters" });
    press("1", { code: "Digit1" });
    expect(writes(calls)).toEqual([]);

    fireEvent.change(within(sheet).getByLabelText("Lighting"), { target: { value: "ir" } });
    await waitFor(() =>
      expect(calls.some((c) => c.url.searchParams.get("lighting") === "ir")).toBe(true),
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull();
    expect(screen.getByRole("button", { name: "Filters (1)" })).toBeTruthy();
  });

  it("sets the posture from the More sheet's segmented control", async () => {
    const calls = renderPage(baseRoutes());
    await screen.findByRole("button", { name: /^Crop 101,/ });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const sheet = screen.getByRole("dialog", { name: "More actions" });
    fireEvent.click(within(sheet).getByRole("radio", { name: "Sitting" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({ identity: null, posture: "sitting" });
    await waitFor(() =>
      expect(
        within(sheet).getByRole("radio", { name: "Sitting" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
  });
});
