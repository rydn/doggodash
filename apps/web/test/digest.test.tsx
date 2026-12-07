// Daily digest page (docs/summaries-design.md 3.5 and 8.6): pure helpers, the /digest/$day view
// (blind card, links, every bark counted, prose labelled below the facts), the page's loading of
// a day, and the evening digest settings. Synthetic data only: "Dog A" / "Dog B".
import { defaultStatsSettings } from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DigestPage, DigestView } from "../src/pages/digest/DigestPage.js";
import {
  canGoNext,
  captionLink,
  digestDogLook,
  digestTitle,
  formatDigestDay,
  parseDigestDay,
  proseLabel,
  times,
} from "../src/pages/digest/digest-math.js";
import { PROSE_POLL_MS, prosePollMs } from "../src/pages/home/DigestCards.js";
import { settingsPatch } from "../src/pages/settings/index.js";
import { statsPatch } from "../src/pages/settings/StatsFields.js";
import { settingsFixture } from "./admin-fixtures.js";
import {
  DIGEST_TODAY,
  DIGEST_YESTERDAY,
  digestCaptionFixture,
  digestDogFixture,
  digestFixture,
} from "./digest-fixtures.js";
import { fetchStub } from "./fixtures.js";
import { DOGS } from "./identity-fixtures.js";
import { routerHarness } from "./router-harness.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("digest math", () => {
  it("titles a day relative to today", () => {
    expect(digestTitle(DIGEST_TODAY, DIGEST_TODAY, true)).toBe("Today so far");
    expect(digestTitle(DIGEST_TODAY, DIGEST_TODAY, false)).toBe("Today");
    expect(digestTitle(DIGEST_YESTERDAY, DIGEST_TODAY, false)).toBe("Yesterday");
    expect(digestTitle("2026-12-01", DIGEST_TODAY, false)).toBe("Tuesday 1 December 2026");
    expect(formatDigestDay("2026-12-07")).toBe("Monday 7 December 2026");
  });

  it("accepts only real days in the URL and never goes past today", () => {
    expect(parseDigestDay("2026-12-06")).toBe("2026-12-06");
    expect(parseDigestDay("2026-02-30")).toBeNull();
    expect(parseDigestDay("today")).toBeNull();
    expect(canGoNext(DIGEST_YESTERDAY, DIGEST_TODAY)).toBe(true);
    expect(canGoNext(DIGEST_TODAY, DIGEST_TODAY)).toBe(false);
  });

  it("labels the prose with its provider and model", () => {
    expect(proseLabel({ provider: "gemini", model: "gemini-3.5-flash-lite" })).toBe(
      "Written by Gemini · gemini-3.5-flash-lite",
    );
    expect(proseLabel({ provider: "local", model: "qwen3-vl-2b-instruct-q4_k_m" })).toBe(
      "Written by Local · qwen3-vl-2b-instruct-q4_k_m",
    );
  });

  it("names a dog only for a key above 0, never the held-out key", () => {
    expect(digestDogLook(1, DOGS)).toEqual({ label: "Dog A", color: "#e8590c", hidden: false });
    expect(digestDogLook(-2, DOGS)).toEqual({
      label: "Hidden during blind review",
      color: undefined,
      hidden: true,
    });
    expect(digestDogLook(-1, DOGS).label).toBe("A dog (not identified)");
    expect(digestDogLook(9, DOGS).label).toBe("Dog #9");
  });

  it("links a notable caption to its drawer", () => {
    expect(captionLink({ subjectKind: "track", subjectId: 5 })).toEqual({ track: 5 });
    expect(captionLink({ subjectKind: "bark", subjectId: 6 })).toEqual({
      tab: "barks",
      episode: 6,
    });
    expect([1, 2, 5].map(times)).toEqual(["once", "twice", "5 times"]);
  });
});

async function renderView(digest = digestFixture(), today = DIGEST_TODAY) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const harness = routerHarness(
    <QueryClientProvider client={client}>
      <DigestView
        digest={digest}
        today={today}
        dogs={DOGS}
        cameraName={(id) => (id === "garden" ? "Garden" : id)}
        household={undefined}
      />
    </QueryClientProvider>,
  );
  render(harness.element);
  await screen.findByRole("navigation", { name: "Days" });
}

const href = (el: HTMLElement) => el.getAttribute("href");

describe("DigestView", () => {
  it("shows the summary, household, dogs, cameras and notable moments with their links", async () => {
    await renderView();
    const summary = await screen.findByRole("region", { name: "Today so far" });
    expect(within(summary).getByText(digestFixture().headline)).toBeTruthy();
    expect(within(summary).getAllByRole("listitem")).toHaveLength(4);

    const household = screen.getByRole("region", { name: "Household" });
    expect(href(within(household).getByRole("link", { name: /Longest bout: 3 min/ }))).toBe(
      "/events?tab=barks&episode=77",
    );
    expect(href(within(household).getByRole("link", { name: "Every bark of the day" }))).toBe(
      `/events?tab=barks&from=${DIGEST_TODAY}&to=${DIGEST_TODAY}`,
    );

    const dogA = screen.getByRole("region", { name: "Dog A" });
    expect(within(dogA).getByText("Digging once (3 min)")).toBeTruthy();
    expect(href(within(dogA).getByRole("link", { name: "Events" }))).toBe(
      `/events?dog=1&from=${DIGEST_TODAY}&to=${DIGEST_TODAY}`,
    );

    const garden = screen.getByRole("region", { name: "Garden" });
    expect(href(within(garden).getByRole("link", { name: "Open timeline" }))).toBe(
      `/timeline/garden?t=${Date.parse(`${DIGEST_TODAY}T00:00:00Z`)}`,
    );

    const moments = screen.getByRole("region", { name: "Notable moments" });
    const moment = within(moments).getByRole("link");
    expect(href(moment)).toBe("/events?track=501");
    expect(moment.textContent).toContain("14:05");
    expect(moment.textContent).toContain("Local · qwen3-vl-2b-instruct-q4_k_m, can be wrong");

    // Day arrows: back to yesterday, no forward arrow on today.
    const nav = screen.getByRole("navigation", { name: "Days" });
    expect(href(within(nav).getByRole("link", { name: /Previous day/ }))).toBe(
      `/digest/${DIGEST_YESTERDAY}`,
    );
    expect(within(nav).queryByRole("link", { name: /Next day/ })).toBeNull();
  });

  it("links a bark caption to the bark drawer and moves forward from a past day", async () => {
    await renderView(
      digestFixture({
        day: DIGEST_YESTERDAY,
        captions: [digestCaptionFixture({ subjectKind: "bark", subjectId: 61 })],
      }),
    );
    expect(screen.getByRole("region", { name: "Yesterday" })).toBeTruthy();
    const moments = screen.getByRole("region", { name: "Notable moments" });
    expect(href(within(moments).getByRole("link"))).toBe("/events?tab=barks&episode=61");
    expect(href(screen.getByRole("link", { name: /Next day/ }))).toBe(`/digest/${DIGEST_TODAY}`);
  });

  it("shows a grey unnamed card for a dog held out for a blind review", async () => {
    await renderView(
      digestFixture({
        dogs: [digestDogFixture({ dogKey: -2, line: "A dog: active 40 min." })],
        lines: ["Some sightings are hidden during a blind review."],
      }),
    );
    const card = screen.getByRole("region", { name: "Hidden during blind review" });
    expect(card.className).toMatch(/hiddenCard/);
    expect(within(card).getByText("A dog: active 40 min.")).toBeTruthy();
    expect(screen.queryByText(/Dog A|Dog B/)).toBeNull();
  });

  it("counts every bark even without notable captions", async () => {
    await renderView(digestFixture({ captions: [] }));
    const household = screen.getByRole("region", { name: "Household" });
    expect(within(household).getByText("4")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Notable moments" })).toBeNull();
  });

  it("shows the prose labelled below the facts, never in their place", async () => {
    const facts = digestFixture();
    await renderView(
      digestFixture({
        prose: {
          text: "The dogs had a busy afternoon digging by the fence.",
          provider: "local",
          model: "qwen3-vl-2b-instruct-q4_k_m",
          createdMs: Date.parse(`${DIGEST_TODAY}T15:00:00Z`),
        },
      }),
    );
    const summary = screen.getByRole("region", { name: "Today so far" });
    const headline = within(summary).getByText(facts.headline);
    for (const line of facts.lines) expect(within(summary).getByText(line)).toBeTruthy();
    const prose = within(summary).getByText(/busy afternoon/);
    expect(headline.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      within(summary).getByText("Written by Local · qwen3-vl-2b-instruct-q4_k_m, can be wrong"),
    ).toBeTruthy();
  });
});

describe("DigestPage", () => {
  function renderPage(day: string | null | undefined) {
    const stub = fetchStub({
      "GET /api/summaries/digest": { body: digestFixture({ day: DIGEST_YESTERDAY }) },
      "GET /api/dogs": { body: { dogs: DOGS } },
      "GET /api/cameras": { body: [] },
      "GET /api/stats/days": { body: [] },
    });
    vi.stubGlobal("fetch", stub.fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      routerHarness(
        <QueryClientProvider client={client}>
          <DigestPage day={day} />
        </QueryClientProvider>,
      ).element,
    );
    return stub.calls;
  }

  it("asks for the day of the URL", async () => {
    const calls = renderPage(DIGEST_YESTERDAY);
    expect(await screen.findByRole("region", { name: "Household" })).toBeTruthy();
    expect(calls.map((c) => c.url)).toContain(`/api/summaries/digest?day=${DIGEST_YESTERDAY}`);
  });

  it("says when the URL's day is not a date and asks for nothing", async () => {
    const calls = renderPage(null);
    expect(await screen.findByText("That is not a day")).toBeTruthy();
    expect(calls.filter((c) => c.url.startsWith("/api/summaries/digest"))).toHaveLength(0);
  });
});

describe("evening digest settings", () => {
  it("patches the digest hour and the evening digest toggle", () => {
    const stats = defaultStatsSettings();
    expect(statsPatch(stats, { ...stats, digestHour: 21 })).toEqual({ digestHour: 21 });
    expect(statsPatch(stats, stats)).toBeNull();
    const current = settingsFixture();
    const next = {
      ...current,
      notify: { ...current.notify, dailyDigest: true },
      stats: { ...current.stats, digestHour: 19 },
    };
    expect(settingsPatch(current, next)).toEqual({
      notify: { dailyDigest: true },
      stats: { digestHour: 19 },
    });
  });
});

describe("Yesterday card prose poll", () => {
  const prose = { text: "A calm day.", provider: "local" as const, model: "m", createdMs: 1 };

  it("asks once more about 10 s after a closed day came without prose, then stops", () => {
    expect(prosePollMs({ partial: false, prose: null }, 1)).toBe(PROSE_POLL_MS);
    expect(PROSE_POLL_MS).toBe(10_000);
    // The second answer (the poll, or an SSE refetch) ends it, prose or not.
    expect(prosePollMs({ partial: false, prose: null }, 2)).toBe(false);
  });

  it("never polls with prose present, for today, or before the first answer", () => {
    expect(prosePollMs({ partial: false, prose }, 1)).toBe(false);
    expect(prosePollMs({ partial: true, prose: null }, 1)).toBe(false);
    expect(prosePollMs(undefined, 0)).toBe(false);
  });
});
