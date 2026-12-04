// Chart colours come from the design tokens in styles/global.css, so charts follow the same
// dark/light switch (prefers-color-scheme) as the rest of the app.
import { useEffect, useState } from "react";
import type uPlot from "uplot";

export interface ChartTokens {
  bg: string;
  surface1: string;
  surface2: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  ok: string;
  warn: string;
  danger: string;
  font: string;
  mono: string;
}

/** The CSS custom property behind each token. */
export const TOKEN_VARS: Readonly<Record<keyof ChartTokens, string>> = {
  bg: "--bg",
  surface1: "--surface-1",
  surface2: "--surface-2",
  border: "--border",
  text: "--text",
  textMuted: "--text-muted",
  accent: "--accent",
  ok: "--ok",
  warn: "--warn",
  danger: "--danger",
  font: "--font",
  mono: "--mono",
};

/** The dark defaults of global.css, used when a variable is missing (tests, detached nodes). */
export const FALLBACK_TOKENS: Readonly<ChartTokens> = {
  bg: "#0f1115",
  surface1: "#171a21",
  surface2: "#222631",
  border: "#2e3340",
  text: "#e6e8ee",
  textMuted: "#9aa1b2",
  accent: "#5b9dff",
  ok: "#3ccf7e",
  warn: "#f2b33d",
  danger: "#ff6b6b",
  font: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  mono: 'ui-monospace, "SF Mono", Menlo, monospace',
};

const LIGHT_QUERY = "(prefers-color-scheme: light)";

/** Reads the tokens from computed styles (default: the document root). */
export function readChartTokens(
  style: Pick<CSSStyleDeclaration, "getPropertyValue"> | null = rootStyle(),
): ChartTokens {
  const tokens = { ...FALLBACK_TOKENS };
  if (!style) return tokens;
  for (const key of Object.keys(TOKEN_VARS) as (keyof ChartTokens)[]) {
    const value = style.getPropertyValue(TOKEN_VARS[key]).trim();
    if (value) tokens[key] = value;
  }
  return tokens;
}

function rootStyle(): CSSStyleDeclaration | null {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return null;
  return getComputedStyle(document.documentElement);
}

/** Calls `onChange` when the OS colour scheme flips; returns the unsubscribe function. */
export function subscribeColorScheme(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(LIGHT_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** The current tokens, re-read when the colour scheme changes. */
export function useChartTokens(): ChartTokens {
  const [tokens, setTokens] = useState(readChartTokens);
  useEffect(() => subscribeColorScheme(() => setTokens(readChartTokens())), []);
  return tokens;
}

/** Fallback series colours when a chart has no colours of its own (dog colours come from the API). */
export function seriesPalette(t: ChartTokens): string[] {
  return [t.accent, t.ok, t.warn, t.danger, t.textMuted];
}

/** An ECharts theme object built from the tokens (passed to init, never registered globally). */
export function echartsTheme(t: ChartTokens): Record<string, unknown> {
  const axis = {
    axisLine: { lineStyle: { color: t.border } },
    axisTick: { lineStyle: { color: t.border } },
    axisLabel: { color: t.textMuted },
    splitLine: { lineStyle: { color: t.border, opacity: 0.6 } },
    nameTextStyle: { color: t.textMuted },
  };
  return {
    backgroundColor: "transparent",
    color: seriesPalette(t),
    textStyle: { color: t.text, fontFamily: t.font },
    categoryAxis: axis,
    valueAxis: axis,
    timeAxis: axis,
    logAxis: axis,
    legend: { textStyle: { color: t.textMuted } },
    // The tooltip container's colours are applied by ECharts through CSSOM (style.cssText), which
    // the strict CSP allows; its content comes from tooltip.ts.
    tooltip: {
      backgroundColor: t.surface1,
      borderColor: t.border,
      textStyle: { color: t.text, fontFamily: t.font },
    },
    visualMap: { textStyle: { color: t.textMuted } },
    calendar: {
      itemStyle: { color: t.surface2, borderColor: t.bg },
      splitLine: { lineStyle: { color: t.border } },
      dayLabel: { color: t.textMuted },
      monthLabel: { color: t.textMuted },
      yearLabel: { color: t.textMuted },
    },
    dataZoom: {
      textStyle: { color: t.textMuted },
      borderColor: t.border,
      fillerColor: "rgba(128, 128, 128, 0.15)",
    },
  };
}

/** Fills colours on uPlot axes that do not set their own (default: an x and a y axis). */
export function themedUPlotAxes(
  axes: readonly uPlot.Axis[] | undefined,
  t: ChartTokens,
): uPlot.Axis[] {
  const list = axes && axes.length > 0 ? axes : [{}, {}];
  return list.map((axis) => ({
    ...axis,
    stroke: axis.stroke ?? t.textMuted,
    font: axis.font ?? `11px ${t.font}`,
    grid: { stroke: t.border, width: 1, ...axis.grid },
    ticks: { stroke: t.border, width: 1, ...axis.ticks },
  }));
}
