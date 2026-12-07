// Statistics page (/stats) against fixture responses: the Overview cards, chips and links, the
// Activity tab's requests and clicks, the lazy route and the SSE invalidation. jsdom has no
// canvas, so the two chart wrappers are replaced by fakes that record their props.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyServerEvent } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import type { EChartProps } from "../src/components/charts/EChart.js";
import type { UPlotChartProps } from "../src/components/charts/UPlotChart.js";
import { StatsPage } from "../src/pages/stats/index.js";
import {
  overviewCards,
  sparklineOption,
  sparkPoints,
  sparkRange,
} from "../src/pages/stats/overview-math.js";
import type { StatsSearch } from "../src/pages/stats/stats-search.js";
import { createAppRouter } from "../src/router.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { cameraFixture } from "./fixtures.js";
import {
  HIGH_BARK_FLAGS,
  overviewFixture,
  qualityFixture,
  STATS_DAY,
  STATS_T0,
  STATS_TZ,
  seriesFixture,
  statsDayFixture,
  statsDayStart,
  statsStatusFixture,
} from "./stats-fixtures.js";

const charts = vi.hoisted(() => ({
  echarts: [] as EChartProps[],
  uplots: [] as UPlotChartProps[],
}));

vi.mock("../src/components/charts/EChart.js", () => ({
  EChart: (props: EChartProps) => {
    charts.echarts.push(props);
    return <div role="img" aria-label={props.ariaLabel} />;
  },
}));

vi.mock("../src/components/charts/UPlotChart.js", () => ({
  UPlotChart: (props: UPlotChartProps) => {
    charts.uplots.push(props);
    return <div role="img" aria-label={props.ariaLabel} />;
  },
}));

// TanStack Router scrolls on navigation; jsdom does not implement it.
window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  charts.echarts.length = 0;
  charts.uplots.length = 0;
});

type Reply = { status?: number; body?: unknown } | undefined;

function stubApi(handler: (url: URL) => Reply): URL[] {
  const calls: URL[] = [];
  const stub = async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(url);
    const reply = handler(url);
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

function api(overview = overviewFixture(), status: Reply = { body: statsStatusFixture() }) {
  return (url: URL): Reply => {
    switch (url.pathname) {
      case "/api/stats/status":
        return status;
      case "/api/stats/overview":
        return { body: { ...overview, day: url.searchParams.get("day") ?? overview.day } };
      case "/api/dogs":
        return { body: { dogs: [DOG_A, DOG_B] } };
      case "/api/cameras":
        return { body: [cameraFixture({ id: "fake-1", name: "Fake 1" })] };
      case "/api/stats/days": {
        const to = url.searchParams.get("to") ?? STATS_DAY;
        return { body: [statsDayFixture(to)] };
      }
      case "/api/stats/series": {
        const from = Number(url.searchParams.get("from"));
        return {
          body: seriesFixture(from / 1000, 300, {
            activeMs: [60_000, 0],
            restingMs: [0, 60_000],
            visibleMs: [60_000, 60_000],
            analysedMs: [300_000, 300_000],
          }),
        };
      }
      default:
        return undefined;
    }
  };
}

function Harness({ initial }: { initial: StatsSearch }) {
  const [search, setSearch] = useState(initial);
  return <StatsPage search={search} onSearchChange={setSearch} />;
}

function renderStats(initial: StatsSearch = {}) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <Harness initial={initial} />,
  });
  const events = createRoute({
    getParentRoute: () => rootRoute,
    path: "/events",
    component: () => <p>events page</p>,
  });
  const timeline = createRoute({
    getParentRoute: () => rootRoute,
    path: "/timeline/$cameraId",
    component: () => <p>timeline page</p>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, events, timeline]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return router;
}

const hrefOf = (el: HTMLElement) => el.closest("a")?.getAttribute("href");

describe("Overview tab", () => {
  it("shows a card per dog in the user's order, the grey unknown card and the household", async () => {
    stubApi(api());
    renderStats();
    const list = await screen.findByRole("list", { name: "Dogs" });
    await within(list).findByRole("article", { name: "Dog A" });
    const titles = within(list)
      .getAllByRole("heading")
      .map((h) => h.textContent);
    // Hidden had nothing that day: no card.
    expect(titles).toEqual(["Dog A", "Dog B", "Unknown dog", "Household"]);
  });

  it("puts the headline flag and the quality on the values, with the numbers in tooltips", async () => {
    stubApi(api());
    renderStats();
    const card = await screen.findByRole("article", { name: "Dog A" });
    const chip = within(card).getByText("3.0x usual");
    expect(chip.getAttribute("title")).toContain(
      "28-day: median 2 min, MAD 30 s (28 valid days), above usual",
    );
    expect(chip.getAttribute("title")).toContain("7-day: median 1 h 00 min");
    const quality = within(card).getAllByText("Good data")[0];
    expect(quality?.getAttribute("title")).toContain("Analysed 97% of the day");
    const unknown = await screen.findByRole("article", { name: "Unknown dog" });
    expect(within(unknown).getAllByText("learning").length).toBeGreaterThan(0);
  });

  it("links every value to the events or clip behind it", async () => {
    stubApi(api());
    renderStats();
    const card = await screen.findByRole("article", { name: "Dog A" });
    expect(hrefOf(within(card).getByText("2 h 00 min"))).toBe(
      `/events?dog=1&from=${STATS_DAY}&to=${STATS_DAY}`,
    );
    expect(hrefOf(within(card).getByText(/^6 min in 4 episodes/))).toBe(
      `/events?tab=barks&from=${STATS_DAY}&to=${STATS_DAY}`,
    );
    expect(hrefOf(within(card).getByText(/^3 min at/))).toBe("/events?tab=barks&episode=7");
    const household = screen.getByRole("article", { name: "Household" });
    // The household's longest bout was pruned: its clip.
    expect(hrefOf(within(household).getByText(/^3 min at/))).toBe(
      `/timeline/fake-1?t=${STATS_T0 + 21 * 3_600_000}`,
    );
    expect(hrefOf(within(household).getByText("1 h 00 min"))).toBe(
      `/events?class=person&from=${STATS_DAY}&to=${STATS_DAY}`,
    );
  });

  it("draws a 28-day sparkline per card and opens the clicked day", async () => {
    const calls = stubApi(api());
    const router = renderStats();
    await screen.findByRole("article", { name: "Dog A" });
    await waitFor(() =>
      expect(charts.echarts.some((p) => p.ariaLabel === "Dog A: Active, last 28 days")).toBe(true),
    );
    const days = calls.filter((u) => u.pathname === "/api/stats/days");
    expect(days.map((u) => u.searchParams.get("dogKey")).sort()).toEqual(["-1", "0", "1", "2"]);
    expect(days[0]?.searchParams.get("from")).toBe("2026-10-28");
    const spark = charts.echarts.findLast((p) => p.ariaLabel === "Dog A: Active, last 28 days");
    act(() => spark?.onPointClick?.({ value: 3, day: "2026-11-20" }, {} as never));
    await waitFor(() => expect(router.state.location.pathname).toBe("/events"));
    expect(router.state.location.search).toEqual({ dog: 1, from: "2026-11-20", to: "2026-11-20" });
  });

  it("moves between days and asks for the chosen one", async () => {
    const calls = stubApi(api());
    renderStats({ day: "2026-11-20" });
    await screen.findByRole("article", { name: "Dog A" });
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    await waitFor(() =>
      expect(
        calls.some(
          (u) => u.pathname === "/api/stats/overview" && u.searchParams.get("day") === "2026-11-19",
        ),
      ).toBe(true),
    );
  });

  it("warns when the day's coverage is poor", async () => {
    stubApi(api(overviewFixture({ quality: qualityFixture({ analysed: 0.3, grade: "poor" }) })));
    renderStats();
    expect(await screen.findByText("Poor coverage: the numbers undercount")).toBeTruthy();
  });
});

describe("overview math", () => {
  it("never names dogs itself and keeps archived or deleted dogs visible", () => {
    const cards = overviewCards(overviewFixture(), [DOG_B]);
    expect(cards.map((c) => c.title)).toEqual(["Dog B", "Dog #1", "Unknown dog"]);
    expect(cards[0]?.color).toBe(DOG_B.color);
    expect(cards[1]?.color).toBeNull();
  });

  it("fills missing days and draws the usual band from the headline flag", () => {
    const { from, to } = sparkRange(STATS_DAY);
    const points = sparkPoints([statsDayFixture(STATS_DAY)], "activeMs", from, to);
    expect(points).toHaveLength(28);
    expect(points[0]).toEqual({ day: "2026-10-28", value: null });
    expect(points[27]).toEqual({ day: STATS_DAY, value: 40 * 60_000 });
    const option = sparklineOption(points, "barkMs", "#e4572e", HIGH_BARK_FLAGS);
    const series = (option.series as Record<string, unknown>[])[0] as {
      data: { value: number | null }[];
      markArea: { data: [{ yAxis: number }, { yAxis: number }][] };
      markLine: { data: { yAxis: number }[] };
    };
    expect(series.data[27]?.value).toBe(40);
    expect(series.markLine.data[0]?.yAxis).toBe(2);
    const [lo, hi] = series.markArea.data[0] ?? [];
    expect(lo?.yAxis).toBeCloseTo((120_000 - 1.4826 * 30_000) / 60_000);
    expect(hi?.yAxis).toBeCloseTo((120_000 + 1.4826 * 30_000) / 60_000);
  });
});

describe("Activity tab", () => {
  it("asks for the series and days of the range and opens the day of a clicked bucket", async () => {
    const calls = stubApi(api());
    const router = renderStats({ tab: "activity", from: "2026-11-18", to: "2026-11-24" });
    await waitFor(() => expect(charts.uplots.length).toBeGreaterThan(0));
    // Days of the stats zone (from /api/stats/status), which differs from the process zone.
    const all = calls.filter((u) => u.pathname === "/api/stats/series");
    expect(all).toHaveLength(1);
    const series = all[0];
    expect(Number(series?.searchParams.get("from"))).toBe(statsDayStart("2026-11-18"));
    expect(Number(series?.searchParams.get("to"))).toBe(statsDayStart("2026-11-25"));
    expect(series?.searchParams.get("camera")).toBe("*");
    expect(series?.searchParams.has("dogKey")).toBe(false);
    const days = calls.find((u) => u.pathname === "/api/stats/days");
    expect(days?.searchParams.get("from")).toBe("2026-10-21");
    expect(days?.searchParams.get("dogKey")).toBe("0");

    const plot = charts.uplots.at(-1);
    expect(plot?.data[3]).toEqual([1, 0]);
    expect(charts.echarts.at(-1)?.ariaLabel).toBe(
      "Active time by hour of day from 2026-11-18 to 2026-11-24",
    );
    const t0 = statsDayStart("2026-11-18") / 1000;
    act(() => plot?.onCursorClick?.(t0 + 30, 0));
    await waitFor(() => expect(router.state.location.pathname).toBe("/events"));
    expect(router.state.location.search).toEqual({
      class: "dog",
      from: "2026-11-18",
      to: "2026-11-18",
    });
  });

  it("opens the clip when one camera is chosen", async () => {
    stubApi(api());
    const router = renderStats({
      tab: "activity",
      from: "2026-11-24",
      to: "2026-11-24",
      dog: 2,
      camera: "fake-1",
    });
    await waitFor(() => expect(charts.uplots.length).toBeGreaterThan(0));
    const t0 = statsDayStart("2026-11-24") / 1000;
    act(() => charts.uplots.at(-1)?.onCursorClick?.(t0 + 310, 1));
    await waitFor(() => expect(router.state.location.pathname).toBe("/timeline/fake-1"));
    expect(router.state.location.search).toEqual({ t: (t0 + 300) * 1000 });
  });
});

describe("Activity tab without the stats zone", () => {
  it("falls back to the browser's days when /api/stats/status fails", async () => {
    const calls = stubApi(api(overviewFixture(), { status: 503 }));
    renderStats({ tab: "activity", from: "2026-11-24", to: "2026-11-24" });
    await waitFor(() => expect(charts.uplots.length).toBeGreaterThan(0));
    const series = calls.find((u) => u.pathname === "/api/stats/series");
    expect(Number(series?.searchParams.get("from"))).toBe(new Date(2026, 10, 24).getTime());
  });

  it("defaults the range to the last week ending today in the stats zone", async () => {
    const calls = stubApi(api());
    renderStats({ tab: "activity" });
    await waitFor(() => expect(charts.uplots.length).toBeGreaterThan(0));
    const days = calls.find((u) => u.pathname === "/api/stats/days");
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: STATS_TZ }).format(Date.now());
    expect(days?.searchParams.get("to")).toBe(today);
  });
});

describe("Places tab on a phone", () => {
  it("keeps the range fields in a Filters sheet that edits the search", async () => {
    const calls = stubApi(api());
    renderStats({ tab: "places", from: "2026-11-24", to: "2026-11-24" });
    fireEvent.click(await screen.findByRole("button", { name: "Filters" }));
    const sheet = screen.getByRole("dialog", { name: "Filters" });
    fireEvent.change(within(sheet).getByLabelText("Period"), { target: { value: "night" } });
    await waitFor(() =>
      expect(calls.some((u) => u.searchParams.get("period") === "night")).toBe(true),
    );
    expect((within(sheet).getByLabelText("Period") as HTMLSelectElement).value).toBe("night");
    fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull();
  });
});

describe("page frame", () => {
  it("switches tabs through the search", async () => {
    stubApi(api());
    renderStats();
    await screen.findByRole("article", { name: "Dog A" });
    const views = screen.getByRole("radiogroup", { name: "Statistics view" });
    fireEvent.click(within(views).getByRole("radio", { name: "Barks" }));
    expect(within(views).getByRole("radio", { name: "Barks" }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("registers the /stats route", () => {
    const router = createAppRouter(new QueryClient());
    expect(Object.keys(router.routesByPath)).toContain("/stats");
  });

  it("refreshes every statistic on stats.updated", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    applyServerEvent(client, { type: "stats.updated", days: [STATS_DAY] });
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.stats.all() });
    applyServerEvent(client, { type: "identity.spans", from: 1, to: 2 });
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.identity.spans() });
  });
});
