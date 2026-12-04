import { act, cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  echartsTheme,
  FALLBACK_TOKENS,
  readChartTokens,
  subscribeColorScheme,
  TOKEN_VARS,
  themedUPlotAxes,
} from "../src/components/charts/chart-theme.js";
import { EChart } from "../src/components/charts/EChart.js";
import type { ChartOption } from "../src/components/charts/echarts-setup.js";
import {
  cspSafeOption,
  cspTooltip,
  tooltipElement,
  wrapFormatter,
} from "../src/components/charts/tooltip.js";
import {
  cursorPoint,
  isClick,
  themedUPlotOptions,
  UPlotChart,
} from "../src/components/charts/UPlotChart.js";

// jsdom has no canvas: both chart libraries are replaced by fakes that record what the wrappers do.
const fakeChart = {
  setOption: vi.fn(),
  on: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
};
const createEChart = vi.fn((_dom: HTMLElement, _theme: object) => fakeChart);

vi.mock("../src/components/charts/echarts-setup.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEChart: (dom: HTMLElement, theme: object) => createEChart(dom, theme),
}));

interface FakePlot {
  opts: Record<string, unknown>;
  data: unknown;
  over: HTMLDivElement;
  cursor: { left?: number; idx?: number | null };
  width: number;
  setData: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  posToVal: (pos: number, scale: string) => number;
}
const plots: FakePlot[] = [];

vi.mock("uplot", () => ({
  default: class {
    opts: Record<string, unknown>;
    data: unknown;
    over = document.createElement("div");
    cursor: { left?: number; idx?: number | null } = {};
    width: number;
    setData = vi.fn();
    setSize = vi.fn();
    destroy = vi.fn();
    posToVal = (pos: number) => 1_000 + pos * 10;
    constructor(opts: Record<string, unknown>, data: unknown, host: HTMLElement) {
      this.opts = opts;
      this.data = data;
      this.width = opts["width"] as number;
      host.append(this.over);
      plots.push(this as unknown as FakePlot);
    }
  },
}));

const synthetic = (n: number) => Array.from({ length: n }, (_, i) => i * 60);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  plots.length = 0;
});

describe("echarts-setup", () => {
  it("registers the tree-shaken parts once", async () => {
    const actual = await vi.importActual<
      typeof import("../src/components/charts/echarts-setup.js")
    >("../src/components/charts/echarts-setup.js");
    // 4 charts + 9 components + the canvas renderer; adding a part is a deliberate bundle change.
    expect(actual.ECHARTS_PARTS).toHaveLength(14);
    expect(() => {
      actual.ensureECharts();
      actual.ensureECharts();
    }).not.toThrow();
  });
});

describe("chart-theme", () => {
  it("reads the CSS tokens and falls back for missing ones", () => {
    const values: Record<string, string> = { "--text": " #101010 ", "--accent": "#123456" };
    const tokens = readChartTokens({ getPropertyValue: (name: string) => values[name] ?? "" });
    expect(tokens.text).toBe("#101010");
    expect(tokens.accent).toBe("#123456");
    expect(tokens.border).toBe(FALLBACK_TOKENS.border);
    expect(readChartTokens(null)).toEqual(FALLBACK_TOKENS);
    expect(Object.values(TOKEN_VARS).every((v) => v.startsWith("--"))).toBe(true);
  });

  it("builds an ECharts theme from the tokens", () => {
    const tokens = { ...FALLBACK_TOKENS, surface1: "#abcdef", textMuted: "#777777" };
    const theme = echartsTheme(tokens) as {
      tooltip: { backgroundColor: string };
      valueAxis: { axisLabel: { color: string } };
      color: string[];
    };
    expect(theme.tooltip.backgroundColor).toBe("#abcdef");
    expect(theme.valueAxis.axisLabel.color).toBe("#777777");
    expect(theme.color[0]).toBe(tokens.accent);
  });

  it("colours uPlot axes without overriding explicit settings", () => {
    const tokens = { ...FALLBACK_TOKENS, textMuted: "#777777", border: "#333333" };
    const defaults = themedUPlotAxes(undefined, tokens);
    expect(defaults).toHaveLength(2);
    expect(defaults[0]?.stroke).toBe("#777777");
    expect(defaults[1]?.grid).toEqual({ stroke: "#333333", width: 1 });
    const custom = themedUPlotAxes([{ stroke: "red", grid: { show: false } }], tokens);
    expect(custom[0]?.stroke).toBe("red");
    expect(custom[0]?.grid).toEqual({ stroke: "#333333", width: 1, show: false });
  });

  it("follows the colour scheme through matchMedia when it exists", () => {
    const original = window.matchMedia;
    const listeners = new Set<() => void>();
    window.matchMedia = ((query: string) => ({
      media: query,
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    })) as unknown as typeof window.matchMedia;
    try {
      const onChange = vi.fn();
      const stop = subscribeColorScheme(onChange);
      for (const fn of listeners) fn();
      expect(onChange).toHaveBeenCalledTimes(1);
      stop();
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("tooltip (CSP)", () => {
  it("builds content from text nodes, classes and CSSOM colours", () => {
    const el = tooltipElement({
      title: "Dog A <b>bold</b>",
      rows: [
        { label: "Active", value: "42 min", color: "#3ccf7e" },
        { label: '<img src=x onerror="alert(1)">', value: "1" },
      ],
      footer: "Click to open the clips",
    });
    // Markup in the data stays text: nothing was parsed as HTML.
    expect(el.querySelector("b")).toBeNull();
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror="alert(1)">');
    const swatches = el.querySelectorAll("span");
    expect((swatches[0] as HTMLElement).style.backgroundColor).toBe("rgb(60, 207, 126)");
    expect(el.children).toHaveLength(4);
  });

  it("forces richText for tooltips without a function formatter", () => {
    const option: ChartOption = {
      tooltip: { trigger: "axis", formatter: "{b}: {c} {marker}" },
      series: [{ type: "line", data: [1, 2] }],
    };
    const safe = cspSafeOption(option);
    expect(safe.tooltip).toMatchObject({ trigger: "axis", renderMode: "richText" });
    // The input is not modified.
    expect(option.tooltip).not.toHaveProperty("renderMode");
    expect(cspSafeOption({ series: [] })).toEqual({ series: [] });
  });

  it("keeps function formatters in confined HTML mode and turns strings into text", () => {
    const option: ChartOption = {
      tooltip: [
        {
          trigger: "item",
          position: "top",
          confine: false,
          formatter: () => '<span style="color:red">x</span>',
        },
      ],
    };
    const safe = cspSafeOption(option);
    const tooltip = (safe.tooltip as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(tooltip["renderMode"]).toBe("html");
    expect(tooltip["confine"]).toBe(true);
    const out = (tooltip["formatter"] as (p: unknown, t: string) => unknown)({}, "t1");
    expect(out).toBeInstanceOf(HTMLElement);
    expect((out as HTMLElement).querySelector("span")).toBeNull();
    expect((out as HTMLElement).textContent).toBe('<span style="color:red">x</span>');
  });

  it("wraps async formatter callbacks too", () => {
    const delivered: unknown[] = [];
    const wrapped = wrapFormatter((_p, ticket, callback) => {
      callback?.(ticket, "<i>late</i>");
      return "";
    });
    expect(wrapped({}, "t2", (_t, content) => delivered.push(content))).toBe("");
    expect(delivered[0]).toBeInstanceOf(HTMLElement);
    expect((delivered[0] as HTMLElement).textContent).toBe("<i>late</i>");
  });

  it("drops series string templates under an HTML tooltip and wraps series functions", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const option: ChartOption = {
      tooltip: cspTooltip(() => ({ rows: [{ label: "Barks", value: "3" }] })),
      series: [
        { type: "bar", data: [1], tooltip: { formatter: "{marker}{c}" } },
        { type: "bar", data: [2], tooltip: { formatter: () => "<b>2</b>" } },
      ],
    };
    const series = cspSafeOption(option).series as { tooltip: { formatter?: unknown } }[];
    expect(series[0]?.tooltip.formatter).toBeUndefined();
    const fn = series[1]?.tooltip.formatter as (p: unknown, t: string) => HTMLElement;
    expect(fn({}, "t").textContent).toBe("<b>2</b>");
    warn.mockRestore();
  });

  it("cspTooltip builds DOM content and hides on null", () => {
    const tooltip = cspTooltip<{ value: number }>(
      (p) =>
        p.value > 0 ? { title: "Dog B", rows: [{ label: "Rest", value: `${p.value}` }] } : null,
      { trigger: "item" },
    );
    expect(tooltip).toMatchObject({ renderMode: "html", confine: true, trigger: "item" });
    const format = tooltip.formatter as (p: unknown, t: string) => unknown;
    expect((format({ value: 5 }, "t") as HTMLElement).textContent).toContain("Dog B");
    expect(format({ value: 0 }, "t")).toBe("");
  });
});

describe("EChart wrapper", () => {
  const option: ChartOption = {
    xAxis: { type: "category", data: ["00", "01"] },
    yAxis: { type: "value" },
    tooltip: {},
    series: [{ type: "bar", data: [1, 2] }],
  };

  it("initialises once, applies options without merging, forwards clicks and disposes", () => {
    const onPointClick = vi.fn();
    const view = render(
      createElement(EChart, { option, ariaLabel: "Synthetic bars", onPointClick }),
    );
    expect(view.getByRole("img", { name: "Synthetic bars" })).toBeTruthy();
    expect(createEChart).toHaveBeenCalledTimes(1);
    expect(fakeChart.setOption).toHaveBeenCalledTimes(1);
    const [applied, opts] = fakeChart.setOption.mock.calls[0] as [ChartOption, object];
    expect(opts).toEqual({ notMerge: true });
    expect(applied.tooltip).toMatchObject({ renderMode: "richText" });

    const click = fakeChart.on.mock.calls.find((c) => c[0] === "click")?.[1] as (
      e: unknown,
    ) => void;
    click({ data: { day: "2026-01-02" } });
    expect(onPointClick).toHaveBeenCalledWith(
      { day: "2026-01-02" },
      { data: { day: "2026-01-02" } },
    );

    const next: ChartOption = { ...option, series: [{ type: "bar", data: [3, 4] }] };
    view.rerender(
      createElement(EChart, { option: next, ariaLabel: "Synthetic bars", onPointClick }),
    );
    expect(fakeChart.setOption).toHaveBeenCalledTimes(2);
    expect(createEChart).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(fakeChart.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("UPlotChart wrapper", () => {
  const opts = { series: [{}, { label: "Active" }] };
  const data: [number[], number[]] = [synthetic(3), [1, 0, 2]];

  beforeEach(() => {
    plots.length = 0;
  });

  it("creates a themed plot, feeds new data, reports clicks but not drags, and destroys", () => {
    const onCursorClick = vi.fn();
    const view = render(
      createElement(UPlotChart, {
        data,
        opts,
        ariaLabel: "Synthetic series",
        height: 180,
        onCursorClick,
      }),
    );
    expect(plots).toHaveLength(1);
    const plot = plots[0] as FakePlot;
    expect(plot.opts["height"]).toBe(180);
    expect(plot.opts["width"]).toBeGreaterThanOrEqual(100);
    expect((plot.opts["axes"] as unknown[]).length).toBe(2);

    const nextData: [number[], number[]] = [synthetic(3), [2, 2, 2]];
    view.rerender(
      createElement(UPlotChart, {
        data: nextData,
        opts,
        ariaLabel: "Synthetic series",
        height: 180,
        onCursorClick,
      }),
    );
    expect(plot.setData).toHaveBeenCalledWith(nextData);
    expect(plots).toHaveLength(1);

    plot.cursor = { left: 5, idx: 1 };
    act(() => {
      plot.over.dispatchEvent(new MouseEvent("mousedown", { clientX: 10, clientY: 10 }));
      plot.over.dispatchEvent(new MouseEvent("click", { clientX: 12, clientY: 11 }));
    });
    expect(onCursorClick).toHaveBeenCalledWith(1_050, 1);

    act(() => {
      plot.over.dispatchEvent(new MouseEvent("mousedown", { clientX: 10, clientY: 10 }));
      plot.over.dispatchEvent(new MouseEvent("click", { clientX: 60, clientY: 10 }));
    });
    expect(onCursorClick).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(plot.destroy).toHaveBeenCalledTimes(1);
  });

  it("pure helpers: click slop, cursor point and sizing", () => {
    expect(isClick({ x: 0, y: 0 }, { x: 4, y: -4 })).toBe(true);
    expect(isClick({ x: 0, y: 0 }, { x: 5, y: 0 })).toBe(false);
    const posToVal = (pos: number) => pos * 2;
    expect(cursorPoint({ cursor: { left: -10 }, posToVal } as never)).toBeNull();
    expect(cursorPoint({ cursor: {}, posToVal } as never)).toBeNull();
    expect(cursorPoint({ cursor: { left: 3, idx: null }, posToVal } as never)).toEqual({
      x: 6,
      idx: null,
    });
    const full = themedUPlotOptions(opts, FALLBACK_TOKENS, 640, 200);
    expect(full).toMatchObject({ width: 640, height: 200, series: opts.series });
  });
});
