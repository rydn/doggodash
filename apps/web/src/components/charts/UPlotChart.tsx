import { useEffect, useRef } from "react";
import uPlot from "uplot";
// Bundled by Vite into the app's stylesheet (same origin, so style-src 'self' allows it).
import "uplot/dist/uPlot.min.css";
import styles from "./Charts.module.css";
import { type ChartTokens, themedUPlotAxes, useChartTokens } from "./chart-theme.js";

/** uPlot options without the size, which the wrapper takes from its box. */
export type UPlotOptions = Omit<uPlot.Options, "width" | "height">;

export interface UPlotChartProps {
  /** Columnar data: data[0] is x in seconds, then one array per series. */
  data: uPlot.AlignedData;
  opts: UPlotOptions;
  ariaLabel: string;
  /** Plot height in px (default 240). */
  height?: number;
  /** A click (not a drag-zoom) on the plot: the cursor's x in seconds and the nearest index. */
  onCursorClick?: ((x: number, idx: number | null) => void) | undefined;
  className?: string | undefined;
}

/** Pointer travel (px) above which a press is a drag (uPlot's zoom select), not a click. */
export const CLICK_SLOP_PX = 4;

export function isClick(down: { x: number; y: number }, up: { x: number; y: number }): boolean {
  return Math.abs(up.x - down.x) <= CLICK_SLOP_PX && Math.abs(up.y - down.y) <= CLICK_SLOP_PX;
}

/** The full uPlot options for a box: size plus axes coloured from the tokens. */
export function themedUPlotOptions(
  opts: UPlotOptions,
  tokens: ChartTokens,
  width: number,
  height: number,
): uPlot.Options {
  return { ...opts, width, height, axes: themedUPlotAxes(opts.axes, tokens) };
}

/** The cursor position as an x value and data index, or null when the cursor is off the plot. */
export function cursorPoint(
  plot: Pick<uPlot, "cursor" | "posToVal">,
): { x: number; idx: number | null } | null {
  const left = plot.cursor.left;
  if (left === undefined || left < 0) return null;
  const x = plot.posToVal(left, "x");
  if (!Number.isFinite(x)) return null;
  return { x, idx: plot.cursor.idx ?? null };
}

const MIN_WIDTH = 100;

/**
 * A uPlot chart: created when the options, height or colour scheme change, fed new data with
 * setData, resized with its box, destroyed on unmount. uPlot styles through CSSOM only.
 */
export function UPlotChart({
  data,
  opts,
  ariaLabel,
  height = 240,
  onCursorClick,
  className,
}: UPlotChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const dataRef = useRef(data);
  const clickRef = useRef(onCursorClick);
  const tokens = useChartTokens();

  useEffect(() => {
    clickRef.current = onCursorClick;
  }, [onCursorClick]);

  // Declared before the create effect so a new plot starts from the latest data.
  useEffect(() => {
    dataRef.current = data;
    const plot = plotRef.current;
    if (plot && plot.data !== data) plot.setData(data);
  }, [data]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const width = () => Math.max(host.clientWidth, MIN_WIDTH);
    const plot = new uPlot(
      themedUPlotOptions(opts, tokens, width(), height),
      dataRef.current,
      host,
    );
    plotRef.current = plot;

    let down: { x: number; y: number } | null = null;
    const onDown = (e: MouseEvent) => {
      down = { x: e.clientX, y: e.clientY };
    };
    const onClick = (e: MouseEvent) => {
      const start = down;
      down = null;
      if (!start || !isClick(start, { x: e.clientX, y: e.clientY })) return;
      const point = cursorPoint(plot);
      if (point) clickRef.current?.(point.x, point.idx);
    };
    plot.over.addEventListener("mousedown", onDown);
    plot.over.addEventListener("click", onClick);

    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            if (plot.width !== width()) plot.setSize({ width: width(), height });
          })
        : null;
    observer?.observe(host);
    return () => {
      observer?.disconnect();
      plot.over.removeEventListener("mousedown", onDown);
      plot.over.removeEventListener("click", onClick);
      plot.destroy();
      plotRef.current = null;
    };
  }, [opts, tokens, height]);

  return (
    <div
      className={[styles["chart"], styles["uplot"], className].filter(Boolean).join(" ")}
      role="img"
      aria-label={ariaLabel}
    >
      <div ref={hostRef} className={styles["surface"]} />
    </div>
  );
}
