---
name: web/charts-foundation-csp
kind: decision
tags: [phase5, web, csp, charts]
related: [file:apps/web/src/components/charts/tooltip.ts, file:apps/web/src/components/charts/EChart.tsx, file:apps/web/src/components/charts/UPlotChart.tsx, file:apps/web/src/components/charts/echarts-setup.ts, file:apps/web/package.json]
created: 2026-12-04T14:59:01.946Z
updated: 2026-12-04T14:59:01.946Z
---

Web chart foundation (phase 5, swarm run 20261204-cccd19 task #160, 2026-12-04): apps/web depends on echarts 6.1.0 (Apache-2.0) and uplot 1.6.32 (MIT), exact pins, via npm (not vendored). apps/web/src/components/charts/: echarts-setup.ts registers a tree-shaken set once (Bar, Heatmap, Line, Scatter; Calendar, DataZoom, Grid, Legend, MarkArea, MarkLine, Polar, Tooltip, VisualMap; CanvasRenderer) and exports ChartOption; EChart.tsx and UPlotChart.tsx are the only places that create charts. CSP (style-src 'self', no unsafe-inline) stays strict: EChart passes every option through tooltip.ts cspSafeOption, which forces renderMode "richText" for tooltips without a function formatter and, for function formatters, uses html mode with confine:true (no inline-styled arrow) and converts any returned string to a text node; series string formatters are dropped under html mode. ECharts' tooltip container styling uses CSSOM (style.cssText), which CSP allows; HTML strings with style="" are what break. Use cspTooltip(build) for rich tooltips (DOM built with textContent, classes, CSSOM swatch colours). Theme colours come from global.css tokens (chart-theme.ts), re-read on prefers-color-scheme change. uplot touches window.matchMedia at import, so tests must vi.mock("uplot"). Sizes (lazy chunk, vite 8): EChart 672.8 kB min / 223.9 kB gzip, UPlotChart 52.4 kB / 22.9 kB gzip.
