// Dog tagging queue page (/dogs/tag): one track at a time, one-tap dog buttons from /api/dogs,
// PUT correction with an Undo toast, keyboard shortcuts, failure restore, the guesses mode (never
// a guess for a held-out track) and the empty state.
import type { TrackIdentity, TrackSummary } from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearToasts, ToastHost } from "../src/components/ui/index.js";
import { TagQueuePage } from "../src/pages/tag/index.js";
import type { TagSearch } from "../src/pages/tag/tag-search.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { trackFixture } from "./events-fixtures.js";
import { cameraFixture } from "./fixtures.js";
import { trackIdentityFixture } from "./identity-fixtures.js";
import { type RouterHarness, routerHarness } from "./router-harness.js";

afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

const unknownTrack = (id: number) =>
  trackFixture({ id, identity: { status: "unknown", dogId: null, corrected: false } });
const guessedTrack = (id: number, dogId: number) =>
  trackFixture({ id, identity: { status: "dog", dogId, corrected: false } });

function unknownDetail(trackId: number): TrackIdentity {
  return trackIdentityFixture({
    trackId,
    auto: { ...trackIdentityFixture().auto, status: "unknown", dogId: null, confidence: null },
    effective: { status: "unknown", dogId: null },
  });
}

interface Setup {
  unknown?: TrackSummary[];
  guesses?: TrackSummary[];
  details?: Record<number, TrackIdentity>;
  putStatus?: number;
}

function stubApi({ unknown = [], guesses = [], details = {}, putStatus = 200 }: Setup) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://app.test");
    const method = init.method ?? "GET";
    calls.push({
      method,
      url: url.pathname + url.search,
      body: JSON.parse(String(init.body ?? "null")),
    });
    const path = url.pathname;
    if (path === "/api/dogs") return json(200, { dogs: [DOG_A, DOG_B] });
    if (path === "/api/cameras") return json(200, [cameraFixture()]);
    if (path === "/api/analytics/tracks") {
      const tracks = url.searchParams.get("identity") === "dog" ? guesses : unknown;
      return json(200, { tracks, nextCursor: null });
    }
    const m = /^\/api\/identity\/tracks\/(\d+)(\/correction)?$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      const detail = details[id] ?? unknownDetail(id);
      if (method === "PUT" && putStatus !== 200) {
        return json(putStatus, { error: { code: "internal", message: "Server broke" } });
      }
      return json(200, detail);
    }
    return json(404, { error: { code: "not_found", message: path } });
  };
  vi.stubGlobal("fetch", fetch);
  return calls;
}

const writes = (calls: ReturnType<typeof stubApi>) =>
  calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body]);

let harness: RouterHarness | undefined;

function renderPage(search: TagSearch = {}) {
  const onSearchChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  harness = routerHarness(
    <>
      <TagQueuePage search={search} onSearchChange={onSearchChange} />
      <ToastHost />
    </>,
  );
  render(<QueryClientProvider client={client}>{harness.element}</QueryClientProvider>);
  return onSearchChange;
}

const currentCard = () => screen.findByRole("article");

describe("TagQueuePage", () => {
  it("tags the current track with a one-tap dog button and undoes it from the toast", async () => {
    const calls = stubApi({ unknown: [unknownTrack(1), unknownTrack(2)] });
    renderPage();
    const dogs = await screen.findByRole("list", { name: "Dogs" });
    await waitFor(() =>
      expect(
        within(dogs)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Dog A1", "Dog B2"]),
    );
    expect(within(await currentCard()).getByText("Fake 1")).toBeTruthy();
    expect(screen.getByText("0 tagged this session · 2 left")).toBeTruthy();

    fireEvent.click(within(dogs).getByRole("button", { name: "Dog B" }));
    expect(screen.getByText("1 tagged this session · 1 left")).toBeTruthy();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual([
      "PUT",
      "/api/identity/tracks/1/correction",
      { kind: "dog", dogId: 2 },
    ]);
    expect((await currentCard()).querySelector("a")?.getAttribute("href")).toBe("/events?track=2");

    const status = screen.getByRole("status");
    expect(within(status).getByText("Tagged Dog B")).toBeTruthy();
    fireEvent.click(within(status).getByRole("button", { name: "Undo" }));
    expect(screen.getByText("0 tagged this session · 2 left")).toBeTruthy();
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toEqual(["DELETE", "/api/identity/tracks/1/correction", null]);
    expect((await currentCard()).querySelector("a")?.getAttribute("href")).toBe("/events?track=1");
  });

  it("offers Not ours, Not a dog, Mixed and Skip, and keyboard shortcuts", async () => {
    const calls = stubApi({ unknown: [1, 2, 3, 4].map(unknownTrack) });
    renderPage();
    await screen.findByRole("button", { name: "Dog A" });
    fireEvent.click(screen.getByRole("button", { name: "Not a dog" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    fireEvent.keyDown(window, { key: "n" });
    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls)).toEqual([
      ["PUT", "/api/identity/tracks/1/correction", { kind: "not_a_dog" }],
      ["PUT", "/api/identity/tracks/3/correction", { kind: "not_ours" }],
      ["PUT", "/api/identity/tracks/4/correction", { kind: "dog", dogId: 1 }],
    ]);
    expect(screen.getByText("3 tagged this session · 0 left")).toBeTruthy();

    // z undoes the last tag; Mixed via its key.
    fireEvent.keyDown(window, { key: "z" });
    await waitFor(() => expect(writes(calls)).toHaveLength(4));
    expect(writes(calls)[3]).toEqual(["DELETE", "/api/identity/tracks/4/correction", null]);
    fireEvent.keyDown(window, { key: "m" });
    await waitFor(() => expect(writes(calls)).toHaveLength(5));
    expect(writes(calls)[4]).toEqual([
      "PUT",
      "/api/identity/tracks/4/correction",
      { kind: "mixed" },
    ]);
    // Typing in a field never triggers a shortcut.
    const input = document.createElement("input");
    document.body.append(input);
    fireEvent.keyDown(input, { key: "n" });
    input.remove();
    expect(writes(calls)).toHaveLength(5);
  });

  it("leaves keys alone behind an open sheet or when a control handled them", async () => {
    const calls = stubApi({ unknown: [unknownTrack(1), unknownTrack(2)] });
    const onSearchChange = renderPage();
    await screen.findByRole("button", { name: "Dog A" });
    // The Shell's More sheet: a modal <dialog> over the page, with the focus inside it.
    const sheet = document.createElement("dialog");
    sheet.setAttribute("open", "");
    const inside = document.createElement("button");
    sheet.append(inside);
    document.body.append(sheet);
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(inside, { key: "n" });
    fireEvent.keyDown(document.body, { key: "s" });
    sheet.remove();
    // ArrowRight on the Queue SegmentedControl switches the mode; it must not also skip.
    const unknownSegment = screen.getByRole("radio", { name: "Unknown" });
    unknownSegment.focus();
    fireEvent.keyDown(unknownSegment, { key: "ArrowRight" });
    expect(onSearchChange).toHaveBeenCalledWith({ mode: "guesses" });
    // A key some other handler already took.
    const taken = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
    taken.preventDefault();
    window.dispatchEvent(taken);
    expect(screen.queryByText("Skipped")).toBeNull();
    expect(screen.getByText(/^0 tagged this session/)).toBeTruthy();
    expect(writes(calls)).toEqual([]);
    // With nothing in the way the shortcuts work again.
    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
  });

  it("restores the card and says so when a write fails", async () => {
    stubApi({ unknown: [unknownTrack(1), unknownTrack(2)], putStatus: 500 });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Dog A" }));
    expect(await screen.findByText("Could not save the tag: Server broke")).toBeTruthy();
    expect(screen.getByText("0 tagged this session · 2 left")).toBeTruthy();
    expect((await currentCard()).querySelector("a")?.getAttribute("href")).toBe("/events?track=1");
  });

  it("checks guesses from the identity detail, first and highlighted, and never for held-out tracks", async () => {
    // Track 5 is held out: even if a guess leaked into the list or detail, it is never shown.
    const calls = stubApi({
      guesses: [guessedTrack(5, 1), guessedTrack(6, 2)],
      details: {
        5: trackIdentityFixture({ trackId: 5, heldOut: true }),
        6: trackIdentityFixture({
          trackId: 6,
          auto: { ...trackIdentityFixture().auto, dogId: 2, confidence: 0.82 },
          effective: { status: "dog", dogId: 2 },
        }),
      },
    });
    renderPage({ mode: "guesses" });
    expect(await screen.findByText("Looks like Dog B - 82 %")).toBeTruthy();
    expect(screen.queryByText(/Looks like Dog A/)).toBeNull();
    expect((await currentCard()).querySelector("a")?.getAttribute("href")).toBe("/events?track=6");
    const dogs = screen.getByRole("list", { name: "Dogs" });
    expect(within(dogs).getAllByRole("button")[0]?.textContent).toBe("Dog B2");
    expect(calls.some((c) => c.url.includes("identity=dog"))).toBe(true);
    fireEvent.click(within(dogs).getByRole("button", { name: "Dog B" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual([
      "PUT",
      "/api/identity/tracks/6/correction",
      { kind: "dog", dogId: 2 },
    ]);
    expect(await screen.findByText("All caught up")).toBeTruthy();
  });

  it("never shows a guess in the unknown queue for a held-out track", async () => {
    stubApi({
      unknown: [unknownTrack(7)],
      details: { 7: trackIdentityFixture({ trackId: 7, heldOut: true }) },
    });
    renderPage();
    await screen.findByRole("button", { name: "Dog A" });
    await waitFor(() => expect(screen.getAllByRole("listitem").length).toBeGreaterThan(2));
    expect(screen.queryByText(/Looks like/)).toBeNull();
  });

  it("opens the clip with a router link (no reload), blind for a held-out track", async () => {
    stubApi({
      unknown: [unknownTrack(7), unknownTrack(8)],
      details: { 7: trackIdentityFixture({ trackId: 7, heldOut: true }), 8: unknownDetail(8) },
    });
    renderPage();
    const card = await currentCard();
    const clip = within(card).getByRole("link", { name: "Clip" });
    await waitFor(() => expect(clip.getAttribute("href")).toBe("/events?track=7&blind=true"));
    fireEvent.click(clip);
    // SPA navigation: the URL changes and the queue (undo stack and all) stays mounted.
    await waitFor(() => expect(harness?.history.location.pathname).toBe("/events"));
    expect(harness?.history.location.search).toBe("?track=7&blind=true");
    expect(screen.getByRole("article")).toBe(card);
  });

  it("switches mode through the search and shows the empty state", async () => {
    stubApi({});
    const onSearchChange = renderPage();
    expect(await screen.findByText("All caught up")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Label crops" }).getAttribute("href")).toBe(
      "/identity/label",
    );
    fireEvent.click(screen.getByRole("radio", { name: "Check guesses" }));
    expect(onSearchChange).toHaveBeenCalledWith({ mode: "guesses" });
  });
});
