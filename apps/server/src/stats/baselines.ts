// Pure robust baselines and anomaly flags (design 4.8). No DB, no services: callers pass the
// metric's value and its history read from rollup_day. Flags are computed at read time.

import { addDays, type DayKey } from "./time.js";

export type BaselineWindow = 7 | 28;
export type FlagState = "insufficient" | "normal" | "high" | "low";

export type BaselineMetric =
  | "activeMs"
  | "restingMs"
  | "visibleMs"
  | "barkMs"
  | "barkEpisodes"
  | "togetherMs";

/** Smallest absolute change that can count as unusual, per metric (also the sigma floor). */
export const FLOOR_ABS: Readonly<Record<BaselineMetric, number>> = {
  barkMs: 60_000,
  barkEpisodes: 3,
  activeMs: 10 * 60_000,
  restingMs: 30 * 60_000,
  visibleMs: 15 * 60_000,
  togetherMs: 10 * 60_000,
};

/** Consistency constant that makes the MAD estimate sigma for normal data. */
export const MAD_SCALE = 1.4826;
/** sigma is at least this share of the median. */
export const SIGMA_MEDIAN_SHARE = 0.1;

/** settings.stats.anomaly (own shape; the zod schema lives in the shared contracts). */
export interface AnomalySettings {
  k: number;
  minRatio: number;
  minCoverage: number;
  minDays7: number;
  minDays28: number;
}

export const DEFAULT_ANOMALY_SETTINGS: AnomalySettings = {
  k: 3.5,
  minRatio: 2,
  minCoverage: 0.8,
  minDays7: 5,
  minDays28: 14,
};

/** One earlier day of the same metric and window. */
export interface HistoryDay {
  day: DayKey;
  value: number;
  /** Relevant coverage share 0..1 (analysed for vision, listening for barks); null = unknown. */
  coverage: number | null;
  /** horizon_flags set for this metric's column group (kept from an older build). */
  partial: boolean;
}

export interface BaselineFlag {
  window: BaselineWindow;
  state: FlagState;
  /** Median of the valid history days (0 when there are none). */
  median: number;
  /** Median absolute deviation (unscaled; 0 when there are no valid days). */
  mad: number;
  /** Modified z-score; null without valid days. */
  z: number | null;
  /** value / median rounded to 0.1; null when the median is 0 or there are no valid days. */
  ratio: number | null;
  validDays: number;
}

export interface BaselineFlags {
  w7: BaselineFlag;
  w28: BaselineFlag;
  /** w28 unless it is insufficient, else w7. */
  headline: BaselineFlag;
}

export interface BaselineInput {
  /** The day being judged; it is never part of its own history. */
  day: DayKey;
  value: number;
  /** The day's own relevant coverage (low flags need it >= minCoverage); null = unknown. */
  coverage: number | null;
  /** Earlier days in any order; days outside the window are ignored. */
  history: readonly HistoryDay[];
  floorAbs: number;
  settings: AnomalySettings;
}

/** Median of the finite values; null for none. */
export function median(values: readonly number[]): number | null {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = v.length >> 1;
  return v.length % 2 === 1
    ? (v[mid] as number)
    : ((v[mid - 1] as number) + (v[mid] as number)) / 2;
}

/** Median absolute deviation around m (or the median); null for no values. */
export function mad(values: readonly number[], m?: number): number | null {
  const centre = m ?? median(values);
  if (centre === null) return null;
  return median(values.filter(Number.isFinite).map((v) => Math.abs(v - centre)));
}

/** sigma = max(1.4826 MAD, floorAbs, 0.1 median). */
export function robustSigma(m: number, madValue: number, floorAbs: number): number {
  return Math.max(MAD_SCALE * madValue, floorAbs, SIGMA_MEDIAN_SHARE * m);
}

/** Modified z = (x - m) / sigma; null when sigma is 0. */
export function modifiedZ(x: number, m: number, madValue: number, floorAbs: number): number | null {
  const sigma = robustSigma(m, madValue, floorAbs);
  return sigma > 0 ? (x - m) / sigma : null;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/** History values of the window ending the day before `day` that qualify as baseline days. */
export function validHistory(
  day: DayKey,
  history: readonly HistoryDay[],
  window: BaselineWindow,
  minCoverage: number,
): number[] {
  const first = addDays(day, -window);
  return history
    .filter(
      (h) =>
        h.day >= first &&
        h.day < day &&
        !h.partial &&
        h.coverage !== null &&
        h.coverage >= minCoverage &&
        Number.isFinite(h.value),
    )
    .map((h) => h.value);
}

/** Flag for one window. */
export function evaluateWindow(input: BaselineInput, window: BaselineWindow): BaselineFlag {
  const { value: x, floorAbs, settings } = input;
  const values = validHistory(input.day, input.history, window, settings.minCoverage);
  const validDays = values.length;
  const m = median(values);
  if (m === null) {
    return { window, state: "insufficient", median: 0, mad: 0, z: null, ratio: null, validDays };
  }
  const d = mad(values, m) ?? 0;
  const z = modifiedZ(x, m, d, floorAbs);
  const ratio = m > 0 ? round1(x / m) : null;
  const minDays = window === 7 ? settings.minDays7 : settings.minDays28;
  let state: FlagState = "normal";
  if (validDays < minDays) state = "insufficient";
  else if (z !== null && z >= settings.k && x >= settings.minRatio * m && x - m >= floorAbs) {
    state = "high";
  } else if (
    z !== null &&
    z <= -settings.k &&
    x <= m / settings.minRatio &&
    m - x >= floorAbs &&
    input.coverage !== null &&
    input.coverage >= settings.minCoverage
  ) {
    state = "low";
  }
  return { window, state, median: m, mad: d, z, ratio, validDays };
}

/** 7- and 28-day flags plus the headline. */
export function evaluateBaselines(input: BaselineInput): BaselineFlags {
  const w7 = evaluateWindow(input, 7);
  const w28 = evaluateWindow(input, 28);
  return { w7, w28, headline: w28.state !== "insufficient" ? w28 : w7 };
}

/** "3.0x usual", "new" (median 0 and value >= floorAbs), or null when there is nothing to say. */
export function ratioText(value: number, m: number, floorAbs: number): string | null {
  if (m > 0) return `${(value / m).toFixed(1)}x usual`;
  return value >= floorAbs ? "new" : null;
}
