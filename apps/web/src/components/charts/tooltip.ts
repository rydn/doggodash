// CSP-safe ECharts tooltips. The server's CSP has style-src 'self' without 'unsafe-inline', so any
// HTML string that ECharts writes with innerHTML must not carry style="" attributes. ECharts' own
// default tooltip HTML (the series colour markers) and its item arrow do, so:
// - a tooltip with a function formatter renders in HTML mode, but every string it returns becomes
//   a text node (never innerHTML) and the box is confined (no arrow); build the content with
//   tooltipElement / cspTooltip, which use classes and CSSOM colour assignments only;
// - any other tooltip renders with renderMode "richText" (drawn on the canvas, no DOM at all).
// EChart.tsx applies cspSafeOption to every option, so a page cannot opt out by accident.
import styles from "./Charts.module.css";
import type { ChartOption, ChartTooltipOption } from "./echarts-setup.js";

/** One line of a tooltip: an optional colour swatch, a label and a value. */
export interface TooltipRow {
  label: string;
  value: string;
  color?: string | undefined;
}

export interface TooltipContent {
  title?: string | undefined;
  rows: readonly TooltipRow[];
  footer?: string | undefined;
}

/** The parts of ECharts' formatter params the helpers read (an array on axis trigger). */
export interface TooltipPoint {
  seriesName?: string;
  seriesIndex?: number;
  dataIndex?: number;
  name?: string;
  value?: unknown;
  data?: unknown;
  color?: unknown;
}

type Rendered = string | HTMLElement | HTMLElement[];
type Formatter = (
  params: unknown,
  ticket: string,
  callback?: (ticket: string, content: Rendered) => void,
) => Rendered;

function classOf(name: string): string {
  return styles[name] ?? name;
}

function div(doc: Document, className: string, text?: string): HTMLDivElement {
  const el = doc.createElement("div");
  el.className = classOf(className);
  if (text !== undefined) el.textContent = text;
  return el;
}

/** Builds the tooltip DOM with textContent, classes and CSSOM colours only (no innerHTML). */
export function tooltipElement(content: TooltipContent, doc: Document = document): HTMLElement {
  const root = div(doc, "tooltip");
  if (content.title) root.append(div(doc, "tooltipTitle", content.title));
  for (const row of content.rows) {
    const line = div(doc, "tooltipRow");
    if (row.color) {
      const swatch = doc.createElement("span");
      swatch.className = classOf("swatch");
      // CSSOM assignment, which style-src 'self' allows (a style="" attribute would be blocked).
      swatch.style.backgroundColor = row.color;
      line.append(swatch);
    }
    const label = doc.createElement("span");
    label.className = classOf("tooltipLabel");
    label.textContent = row.label;
    const value = doc.createElement("span");
    value.className = classOf("tooltipValue");
    value.textContent = row.value;
    line.append(label, value);
    root.append(line);
  }
  if (content.footer) root.append(div(doc, "tooltipFooter", content.footer));
  return root;
}

/** Plain text as a tooltip element (the safe form of any string a formatter returns). */
export function textTooltipElement(text: string, doc: Document = document): HTMLElement {
  return div(doc, "tooltip", text);
}

function safeRendered(content: Rendered): Rendered {
  return typeof content === "string" && content !== "" ? textTooltipElement(content) : content;
}

/** Wraps a formatter so a returned (or async-delivered) string is shown as text, never as HTML. */
export function wrapFormatter(formatter: Formatter): Formatter {
  return (params, ticket, callback) =>
    safeRendered(
      formatter(
        params,
        ticket,
        callback ? (cbTicket, content) => callback(cbTicket, safeRendered(content)) : undefined,
      ),
    );
}

/**
 * A tooltip option whose content is built by `build` (null hides it). Extra options (trigger,
 * axisPointer, ...) pass through; renderMode, confine and className are fixed.
 */
export function cspTooltip<P = TooltipPoint | TooltipPoint[]>(
  build: (params: P) => TooltipContent | null,
  extra: Omit<ChartTooltipOption, "formatter" | "renderMode"> = {},
): ChartTooltipOption {
  return htmlTooltip({
    ...extra,
    formatter: (params: unknown) => {
      const content = build(params as P);
      return content ? tooltipElement(content) : "";
    },
  });
}

function htmlTooltip(tooltip: ChartTooltipOption): ChartTooltipOption {
  const className = [classOf("tooltipBox"), tooltip.className].filter(Boolean).join(" ");
  return {
    ...tooltip,
    renderMode: "html",
    // A confined tooltip never gets ECharts' arrow, which is HTML with inline styles.
    confine: true,
    className,
    formatter: wrapFormatter(tooltip.formatter as Formatter),
  };
}

function isFunctionTooltip(tooltip: ChartTooltipOption): boolean {
  return typeof tooltip.formatter === "function";
}

function safeTooltip(tooltip: ChartTooltipOption): ChartTooltipOption {
  return isFunctionTooltip(tooltip) ? htmlTooltip(tooltip) : { ...tooltip, renderMode: "richText" };
}

type SeriesTooltip = { formatter?: unknown } & Record<string, unknown>;

function safeSeriesTooltip(tooltip: SeriesTooltip, htmlMode: boolean): SeriesTooltip {
  if (typeof tooltip.formatter === "function") {
    return htmlMode
      ? { ...tooltip, formatter: wrapFormatter(tooltip.formatter as Formatter) }
      : tooltip;
  }
  if (htmlMode && tooltip.formatter !== undefined) {
    // A string template would be written with innerHTML (and "{marker}" adds inline styles).
    const { formatter: _dropped, ...rest } = tooltip;
    if (import.meta.env.DEV) {
      console.warn("EChart: series tooltip string formatters are dropped under the CSP");
    }
    return rest;
  }
  return tooltip;
}

/**
 * Rewrites an option so no tooltip can write inline styles (see the file comment). Pure: the
 * input option is not modified.
 */
export function cspSafeOption(option: ChartOption): ChartOption {
  const raw = option.tooltip;
  if (raw === undefined) return option;
  const tooltips = (Array.isArray(raw) ? raw : [raw]).map((t) =>
    safeTooltip(t as ChartTooltipOption),
  );
  const htmlMode = tooltips.some((t) => t.renderMode === "html");
  const out: ChartOption = {
    ...option,
    tooltip: Array.isArray(raw) ? tooltips : safeTooltip(raw as ChartTooltipOption),
  };
  const series = option.series;
  if (series !== undefined) {
    const seriesList = (Array.isArray(series) ? series : [series]) as Record<string, unknown>[];
    const mapped = seriesList.map((s) => {
      const tooltip = s["tooltip"];
      return tooltip && typeof tooltip === "object"
        ? { ...s, tooltip: safeSeriesTooltip(tooltip as SeriesTooltip, htmlMode) }
        : s;
    });
    out.series = (Array.isArray(series) ? mapped : mapped[0]) as NonNullable<ChartOption["series"]>;
  }
  return out;
}
