// Summaries in the UI (docs/summaries-design.md): recording activity, window summary, recording
// days, and their routes.
export {
  RecordingDaysCache,
  recordingDays,
} from "./days.js";
export {
  classTotals,
  forEachRankedSegment,
  keptUntil,
  type RankedSegmentRow,
  recordingActivity,
} from "./recording.js";
export {
  registerSummaryRoutes,
  type SummaryRouteContext,
  type SummaryRouteServices,
  summaryRouteContext,
} from "./routes.js";
export { barksOf, notableCaptions, type WindowQuery, windowSummary } from "./window.js";
