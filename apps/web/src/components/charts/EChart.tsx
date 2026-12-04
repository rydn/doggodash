import { useEffect, useRef } from "react";
import styles from "./Charts.module.css";
import { echartsTheme, useChartTokens } from "./chart-theme.js";
import {
  type ChartOption,
  createEChart,
  type ECElementEvent,
  type EChartsType,
} from "./echarts-setup.js";
import { cspSafeOption } from "./tooltip.js";

export interface EChartProps {
  option: ChartOption;
  /** Accessible name of the chart (the canvas itself has no text). */
  ariaLabel: string;
  /** CSS height of the chart box (default 240 px). */
  height?: number | string;
  /** Called with the clicked item's data (and the raw ECharts event). */
  onPointClick?: ((data: unknown, event: ECElementEvent) => void) | undefined;
  className?: string | undefined;
}

/**
 * An ECharts canvas: created on mount (and again when the colour scheme changes), resized with
 * its box, replaced with setOption(notMerge) when `option` changes, disposed on unmount. Every
 * option goes through cspSafeOption so tooltips never write inline styles.
 */
export function EChart({ option, ariaLabel, height = 240, onPointClick, className }: EChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const optionRef = useRef(option);
  const appliedRef = useRef<ChartOption | null>(null);
  const clickRef = useRef(onPointClick);
  const tokens = useChartTokens();

  useEffect(() => {
    clickRef.current = onPointClick;
  }, [onPointClick]);

  // Declared before the init effect so the latest option is in optionRef when a chart is created.
  useEffect(() => {
    optionRef.current = option;
    const chart = chartRef.current;
    if (!chart || appliedRef.current === option) return;
    chart.setOption(cspSafeOption(option), { notMerge: true });
    appliedRef.current = option;
  }, [option]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const chart = createEChart(host, echartsTheme(tokens));
    chartRef.current = chart;
    chart.setOption(cspSafeOption(optionRef.current), { notMerge: true });
    appliedRef.current = optionRef.current;
    chart.on("click", (event) => {
      const params = event as ECElementEvent;
      clickRef.current?.(params.data, params);
    });
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(() => chart.resize()) : null;
    observer?.observe(host);
    return () => {
      observer?.disconnect();
      chart.dispose();
      chartRef.current = null;
      appliedRef.current = null;
    };
  }, [tokens]);

  return (
    <div
      className={[styles["chart"], className].filter(Boolean).join(" ")}
      style={{ height }}
      role="img"
      aria-label={ariaLabel}
    >
      <div ref={hostRef} className={styles["surface"]} />
    </div>
  );
}
