// Barks hub (/barks) and the quick bark review queue (/barks/review): one episode at a time, a
// tap labels it through POST /api/audio/labels with an Undo toast (DELETE the new label, or
// PATCH the previous one back), keyboard shortcuts, failure restore, blind held-out episodes,
// "Change dog"; the hub's today card, 7-day and hour bars, per-dog rows and review CTA.
import type {
  AudioLabelSpan,
  BarkEpisodeDetail,
  BarkEpisodeSummary,
  StatsDay,
  TrackIdentity,
} from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearToasts, ToastHost } from "../src/components/ui/index.js";
import { BarkQueuePage, BarksPage } from "../src/pages/barks/index.js";
import { BARK_T0, episodeDetailFixture, episodeFixture, labelFixture } from "./audio-fixtures.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { cameraFixture } from "./fixtures.js";
import { trackIdentityFixture } from "./identity-fixtures.js";
import { labelSpanFixture } from "./label-fixtures.js";
import { routerHarness } from "./router-harness.js";
import { overviewFixture, STATS_DAY, statsDayFixture } from "./stats-fixtures.js";

vi.mock("../src/pages/timeline/PlaybackPlayer.js", () => ({
  PlaybackPlayer: (props: { paused: boolean }) => (
    <div data-testid="player" data-paused={String(props.paused)} />
  ),
}));

afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

interface Setup {
  episodes?: BarkEpisodeSummary[];
  details?: Record<number, BarkEpisodeDetail>;
  spans?: AudioLabelSpan[];
  identity?: TrackIdentity;
  postStatus?: number;
  days?: (dogKey: number) => StatsDay[];
}

function stubApi({
  episodes = [],
  details = {},
  spans = [],
  identity,
  postStatus = 201,
  days = () => [],
}: Setup) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const json = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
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
    if (path === "/api/audio/label-spans") return json(200, spans);
    if (path === "/api/audio/episodes") {
      const review = url.searchParams.get("review");
      const items = review ? episodes.filter((e) => e.review === review) : episodes;
      return json(200, { items, nextCursor: null });
    }
    const one = /^\/api\/audio\/episodes\/(\d+)$/.exec(path);
    if (one) {
      const id = Number(one[1]);
      return json(200, details[id] ?? episodeDetailFixture({ id, label: null }));
    }
    if (path === "/api/audio/labels" && method === "POST") {
      if (postStatus !== 201) {
        return json(postStatus, { error: { code: "internal", message: "Server broke" } });
      }
      const body = JSON.parse(String(init.body));
      return json(201, labelFixture({ id: 90 + body.episodeId, ...body }));
    }
    const label = /^\/api\/audio\/labels\/(\d+)$/.exec(path);
    if (label) {
      if (method === "DELETE") return json(204, null);
      return json(200, labelFixture({ id: Number(label[1]), ...JSON.parse(String(init.body)) }));
    }
    if (/^\/api\/audio\/cameras\/[^/]+\/waveform$/.test(path)) {
      return json(200, { bucketMs: 100, firstMs: BARK_T0, peaks: [0, 20, 200] });
    }
    if (/^\/api\/recordings\/[^/]+\/timeline$/.test(path)) {
      return json(200, { segments: [], gaps: [] });
    }
    const track = /^\/api\/identity\/tracks\/(\d+)(\/correction)?$/.exec(path);
    if (track) return json(200, identity ?? trackIdentityFixture({ trackId: Number(track[1]) }));
    if (path === "/api/stats/overview") return json(200, overviewFixture());
    if (path === "/api/stats/days") {
      return json(200, days(Number(url.searchParams.get("dogKey") ?? 0)));
    }
    return json(404, { error: { code: "not_found", message: path } });
  };
  vi.stubGlobal("fetch", fetch);
  return calls;
}

const writes = (calls: ReturnType<typeof stubApi>) =>
  calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body]);

function renderWith(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const harness = routerHarness(
    <>
      {node}
      <ToastHost />
    </>,
  );
  render(<QueryClientProvider client={client}>{harness.element}</QueryClientProvider>);
  return harness;
}

const ep = (id: number, overrides: Partial<BarkEpisodeSummary> = {}) =>
  episodeFixture({ id, startMs: BARK_T0 - id * 60_000, trackId: null, ...overrides });

async function answer(name: string) {
  const group = await screen.findByRole("group", { name: "Answer" });
  const button = within(group).getByRole("button", { name });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  return button;
}

describe("BarkQueuePage", () => {
  it("confirms the detected kind and undoes it from the toast", async () => {
    const calls = stubApi({ episodes: [ep(1), ep(2, { kind: "howl" })] });
    renderWith(<BarkQueuePage />);
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Bark")).toBeTruthy();
    expect(within(card).getByText("86 % sure")).toBeTruthy();
    expect(screen.getByText("0 reviewed this session · 2 left")).toBeTruthy();

    fireEvent.click(await answer("Yes, bark"));
    expect(screen.getByText("1 reviewed this session · 1 left")).toBeTruthy();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const first = ep(1);
    expect(writes(calls)[0]).toEqual([
      "POST",
      "/api/audio/labels",
      {
        cameraId: "fake-1",
        episodeId: 1,
        startMs: first.startMs,
        endMs: first.endMs,
        label: "bark",
      },
    ]);
    // The next card leads with its own kind.
    expect(await answer("Yes, howl")).toBeTruthy();

    const status = screen.getByRole("status");
    expect(within(status).getByText("Labelled Bark")).toBeTruthy();
    fireEvent.click(within(status).getByRole("button", { name: "Undo" }));
    expect(await answer("Yes, bark")).toBeTruthy();
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toEqual(["DELETE", "/api/audio/labels/91", null]);
  });

  it("answers with the keyboard and patches a previous label back on undo", async () => {
    const calls = stubApi({
      episodes: [ep(1)],
      details: {
        1: episodeDetailFixture({ id: 1, label: labelFixture({ id: 40, label: "unsure" }) }),
      },
    });
    renderWith(<BarkQueuePage />);
    await answer("Yes, bark");
    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.[2]).toMatchObject({ label: "howl" });
    expect(await screen.findByText("All caught up")).toBeTruthy();

    fireEvent.keyDown(window, { key: "z" });
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toEqual(["PATCH", "/api/audio/labels/40", { label: "unsure" }]);
    expect(await screen.findByRole("article")).toBeTruthy();

    fireEvent.keyDown(window, { key: "n" });
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls)[2]?.[2]).toMatchObject({ label: "not_dog" });
  });

  it("leaves keys alone behind an open sheet or when already handled", async () => {
    const calls = stubApi({ episodes: [ep(1), ep(2)] });
    renderWith(<BarkQueuePage />);
    await answer("Yes, bark");
    const sheet = document.createElement("dialog");
    sheet.setAttribute("open", "");
    const inside = document.createElement("button");
    sheet.append(inside);
    document.body.append(sheet);
    for (const key of ["1", "n", "o", "u", "s", " ", "z"]) {
      fireEvent.keyDown(window, { key });
      fireEvent.keyDown(inside, { key });
    }
    sheet.remove();
    const taken = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
    taken.preventDefault();
    window.dispatchEvent(taken);
    expect(screen.queryByText(/^Labelled|^Skipped|^Marked/)).toBeNull();
    expect(screen.getByText("0 reviewed this session · 2 left")).toBeTruthy();
    expect(screen.getByTestId("player").dataset["paused"]).toBe("true");
    expect(writes(calls)).toEqual([]);
    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
  });

  it("skips without writing and plays with Space", async () => {
    const calls = stubApi({ episodes: [ep(1), ep(2)] });
    renderWith(<BarkQueuePage />);
    await answer("Skip");
    expect(screen.getByTestId("player").dataset["paused"]).toBe("true");
    fireEvent.keyDown(window, { key: " " });
    // No recording in the stub: the big Play button is disabled, so Space plays anyway.
    await waitFor(() => expect(screen.getByTestId("player").dataset["paused"]).toBe("false"));
    fireEvent.click(await answer("Skip"));
    expect(screen.getByText("0 reviewed this session · 1 left")).toBeTruthy();
    // After the first play the next card starts on its own.
    expect(screen.getByTestId("player").dataset["paused"]).toBe("false");
    expect(writes(calls)).toEqual([]);
  });

  it("restores the card when the label cannot be saved", async () => {
    stubApi({ episodes: [ep(1)], postStatus: 500 });
    renderWith(<BarkQueuePage />);
    fireEvent.click(await answer("Not a dog"));
    expect(await screen.findByText(/Could not save the label/)).toBeTruthy();
    expect(await screen.findByRole("article")).toBeTruthy();
    expect(screen.getByText("0 reviewed this session · 1 left")).toBeTruthy();
  });

  it("reviews held-out episodes blind: no kind, count, confidence or suggestion", async () => {
    const e = ep(1);
    stubApi({
      episodes: [e],
      spans: [
        labelSpanFixture({ startMs: e.startMs - 1000, endMs: e.startMs + 60_000, heldOut: true }),
      ],
    });
    renderWith(<BarkQueuePage />);
    const group = await screen.findByRole("group", { name: "Answer" });
    await waitFor(() => expect(within(group).getByRole("button", { name: "Bark" })).toBeTruthy());
    const card = screen.getByRole("article");
    expect(within(card).getByText("Blind review")).toBeTruthy();
    expect(within(card).queryByText("86 % sure")).toBeNull();
    expect(within(card).queryByText("3 barks")).toBeNull();
    expect(within(group).queryByRole("button", { name: /^Yes/ })).toBeNull();
    expect(
      within(group)
        .getAllByRole("button")
        .slice(0, 4)
        .map((b) => b.textContent),
    ).toEqual(["Bark1", "Howl2", "Whine3", "Growl4"]);
  });

  it("shows the track's dog and opens the correction sheet", async () => {
    const calls = stubApi({
      episodes: [ep(1, { trackId: 7 })],
      identity: trackIdentityFixture({
        trackId: 7,
        correction: { kind: "dog", dogId: 2, correctedMs: BARK_T0 },
        effective: { status: "dog", dogId: 2 },
      }),
    });
    renderWith(<BarkQueuePage />);
    const card = await screen.findByRole("article");
    expect(await within(card).findByText("Dog B")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Change dog" }));
    const sheet = await screen.findByRole("dialog", { name: "Which dog?" });
    fireEvent.click(await within(sheet).findByRole("button", { name: "Dog A" }));
    await waitFor(() =>
      expect(writes(calls)).toContainEqual([
        "PUT",
        "/api/identity/tracks/7/correction",
        { kind: "dog", dogId: 1 },
      ]),
    );
  });

  it("lists the dog tracks seen during an unattributed bark", async () => {
    stubApi({ episodes: [ep(1)] });
    renderWith(<BarkQueuePage />);
    const list = await screen.findByRole("list", { name: "Dog tracks seen then" });
    expect(within(list).getAllByRole("link")[0]?.getAttribute("href")).toBe("/events?track=7");
  });
});

describe("BarksPage", () => {
  it("shows today, the week, busiest hours, per-dog rows and the review call to action", async () => {
    stubApi({
      episodes: [ep(1), ep(2, { review: "confirmed", kind: "howl" })],
      days: (dogKey) =>
        dogKey === 0
          ? [statsDayFixture(STATS_DAY), statsDayFixture("2026-11-20")]
          : dogKey === 1
            ? [
                statsDayFixture(STATS_DAY, { barkEpisodes: 2 }),
                statsDayFixture("2026-11-21", { barkEpisodes: 3 }),
              ]
            : [],
    });
    renderWith(<BarksPage />);

    const cta = await screen.findByRole("link", { name: /Review 1 barks/ });
    expect(cta.getAttribute("href")).toBe("/barks/review");

    expect(await screen.findByText("31")).toBeTruthy(); // barks today
    expect(screen.getByRole("link", { name: /Longest bout at/ }).getAttribute("href")).toBe(
      `/timeline/fake-1?t=${overviewFixture().household.longestBout?.startMs}`,
    );

    const week = await screen.findByRole("list", { name: "Barks per day" });
    const dayLinks = within(week).getAllByRole("link");
    expect(dayLinks).toHaveLength(7);
    expect(dayLinks[6]?.getAttribute("href")).toBe(
      `/events?tab=barks&from=${STATS_DAY}&to=${STATS_DAY}`,
    );
    expect(await screen.findByText(/Most barking 21:00-22:00/)).toBeTruthy();

    const dogs = await screen.findByRole("list", { name: "Barking per dog" });
    const rows = within(dogs).getAllByRole("listitem");
    expect(rows[0]?.textContent).toContain("Dog A");
    await waitFor(() => expect(rows[0]?.textContent).toContain("/ 5"));
    expect(rows[1]?.textContent).toContain("Dog B");

    const recent = await screen.findByRole("list", { name: "Recent barks" });
    expect(within(recent).getAllByRole("link")[0]?.getAttribute("href")).toBe(
      "/events?tab=barks&episode=1",
    );
    expect(screen.getByRole("link", { name: "Full analysis" }).getAttribute("href")).toBe(
      "/stats?tab=barks",
    );
  });

  it("navigates with router links, without reloading the app", async () => {
    stubApi({ episodes: [ep(1)] });
    const { history } = renderWith(<BarksPage />);
    const full = await screen.findByRole("link", { name: "Full analysis" });
    fireEvent.click(full);
    await waitFor(() => expect(history.location.pathname).toBe("/stats"));
    expect(history.location.search).toBe("?tab=barks");
    const recent = await screen.findByRole("list", { name: "Recent barks" });
    fireEvent.click(await within(recent).findByRole("link"));
    await waitFor(() => expect(history.location.search).toBe("?tab=barks&episode=1"));
    expect(history.location.pathname).toBe("/events");
  });

  it("hides the detected kind of held-out episodes in the recent list", async () => {
    const e = ep(1, { kind: "growl" });
    stubApi({
      episodes: [e],
      spans: [labelSpanFixture({ startMs: e.startMs, endMs: e.startMs + 60_000, heldOut: true })],
    });
    renderWith(<BarksPage />);
    const recent = await screen.findByRole("list", { name: "Recent barks" });
    await waitFor(() => expect(within(recent).getByText(/Bark \(blind review\)/)).toBeTruthy());
    expect(within(recent).queryByText(/Growl/)).toBeNull();
    // The drawer would show the kind and confidence: a blind row links nowhere.
    expect(within(recent).queryAllByRole("link")).toHaveLength(0);
  });

  it("treats an episode running into a held-out span as blind (overlap, not start)", async () => {
    const e = ep(1, { kind: "growl" });
    stubApi({
      episodes: [e],
      spans: [
        labelSpanFixture({ startMs: e.startMs + 1_000, endMs: e.startMs + 60_000, heldOut: true }),
      ],
    });
    renderWith(<BarksPage />);
    const recent = await screen.findByRole("list", { name: "Recent barks" });
    await waitFor(() => expect(within(recent).getByText(/Bark \(blind review\)/)).toBeTruthy());
    expect(within(recent).queryByText(/Growl/)).toBeNull();
  });
});
