// Types shared by the statistics builders, the service and the routes (design-3 s3.4/3.5). No
// runtime dependencies beyond constants, so routes can compile against StatsService before the
// service exists.
import type { StatsStatus } from "@doggodash/shared";
import type { Component } from "../services.js";
import type { NightWindow } from "./time.js";

/**
 * The sources the rollups are derived from, each with its own retention (rule P3). Analysed and
 * listening coverage are separate sources (vision and audio started at different times) but share
 * one column group and one horizon_flags bit.
 */
export const HORIZON_SOURCES = [
  "activity",
  "barks",
  "health",
  "analysed",
  "listening",
  "heat",
  "quality",
] as const;
export type HorizonSource = (typeof HORIZON_SOURCES)[number];

/**
 * Per source, the first instant (UTC ms) from which the source still covers everything. A builder
 * only recomputes a value at or after its source's horizon; earlier stored values are KEPT, never
 * rebuilt from a source retention has already pruned. -Infinity: rebuild everything; +Infinity:
 * rebuild nothing.
 */
export type Horizons = Readonly<Record<HorizonSource, number>>;

/** rollup_day.horizon_flags bits: a column group kept from an older build. */
export const HORIZON_FLAG = {
  activity: 1,
  barks: 2,
  health: 4,
  coverage: 8,
  heat: 16,
  quality: 32,
} as const;

/** The horizon_flags bit of each source. */
export const HORIZON_FLAG_OF: Readonly<Record<HorizonSource, number>> = {
  activity: HORIZON_FLAG.activity,
  barks: HORIZON_FLAG.barks,
  health: HORIZON_FLAG.health,
  analysed: HORIZON_FLAG.coverage,
  listening: HORIZON_FLAG.coverage,
  heat: HORIZON_FLAG.heat,
  quality: HORIZON_FLAG.quality,
};

/** What every builder needs besides the connection. */
export interface StatsContext {
  /** IANA zone of the local stats days. */
  timezone: string;
  nowMs: number;
  horizons: Horizons;
  night: NightWindow;
}

/** The stats area (design-3 s3.5); T8 implements it, the routes code against it. */
export interface StatsService extends Component {
  /** Queues [fromMs, toMs) of one camera ('*': every camera) for the minute pass and marks the days dirty. */
  mark(cameraId: string | "*", fromMs: number, toMs: number, reason: string): void;
  /** Marks the local days [fromDay, toDay] dirty and runs the nightly runner now. */
  rebuild(fromDay: string, toDay: string): Promise<{ days: number }>;
  statsStatus(): StatsStatus;
  timezone(): string;
}
