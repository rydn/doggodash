// Tree-shaken ECharts: only the charts and components the stats pages use, registered once.
// Importing "echarts" itself would pull every chart into the bundle (design-8, K6).
import {
  BarChart,
  type BarSeriesOption,
  HeatmapChart,
  type HeatmapSeriesOption,
  LineChart,
  type LineSeriesOption,
  ScatterChart,
  type ScatterSeriesOption,
} from "echarts/charts";
import {
  CalendarComponent,
  type CalendarComponentOption,
  DataZoomComponent,
  type DataZoomComponentOption,
  GridComponent,
  type GridComponentOption,
  LegendComponent,
  type LegendComponentOption,
  MarkAreaComponent,
  type MarkAreaComponentOption,
  MarkLineComponent,
  type MarkLineComponentOption,
  PolarComponent,
  type PolarComponentOption,
  TooltipComponent,
  type TooltipComponentOption,
  VisualMapComponent,
  type VisualMapComponentOption,
} from "echarts/components";
import { type ComposeOption, type EChartsType, init, use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";

export type { ECElementEvent, EChartsType } from "echarts/core";

/** Every option an EChart in this app may use; anything else is not registered. */
export type ChartOption = ComposeOption<
  | BarSeriesOption
  | HeatmapSeriesOption
  | LineSeriesOption
  | ScatterSeriesOption
  | CalendarComponentOption
  | DataZoomComponentOption
  | GridComponentOption
  | LegendComponentOption
  | MarkAreaComponentOption
  | MarkLineComponentOption
  | PolarComponentOption
  | TooltipComponentOption
  | VisualMapComponentOption
>;

export type ChartTooltipOption = TooltipComponentOption;

/** The registered parts, in one list so a test can check nothing heavy slipped in. */
export const ECHARTS_PARTS = [
  BarChart,
  HeatmapChart,
  LineChart,
  ScatterChart,
  CalendarComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  PolarComponent,
  TooltipComponent,
  VisualMapComponent,
  CanvasRenderer,
];

let registered = false;

/** Registers the parts on first use (idempotent). */
export function ensureECharts(): void {
  if (registered) return;
  use(ECHARTS_PARTS);
  registered = true;
}

/** Creates a canvas chart on `dom` with a theme object (chart-theme.ts). */
export function createEChart(dom: HTMLElement, theme: object): EChartsType {
  ensureECharts();
  return init(dom, theme, { renderer: "canvas" });
}
