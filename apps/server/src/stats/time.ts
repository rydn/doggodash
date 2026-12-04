// Pure local-calendar helpers for the statistics rollups (design P6). No DB, no services, and
// never the process time zone: every function takes an IANA zone explicitly, so results do
// not depend on TZ. Stats days are local days keyed 'YYYY-MM-DD'; hourly arrays always have 24
// slots by local wall hour (a repeated fall-back hour sums into its slot, a skipped spring
// hour stays 0).

import type { Interval } from "./intervals.js";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** Every modern UTC offset and DST transition falls on a UTC quarter hour. */
const QUARTER_MS = 15 * MINUTE_MS;

/** Local calendar day, 'YYYY-MM-DD'. */
export type DayKey = string;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** One stretch of a local day that shows a single wall-clock hour. */
export interface HourSlot {
  /** Local wall hour 0..23. */
  hour: number;
  startMs: number;
  endMs: number;
}

export interface NightWindow {
  /** Local hour the night starts (0..23). */
  startHour: number;
  /** Local hour the night ends (0..23); below startHour means it ends on the next day. */
  endHour: number;
}

export const DEFAULT_NIGHT: NightWindow = { startHour: 19, endHour: 7 };

export type Period = "day" | "night";

// ---------------------------------------------------------------- zones

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  if (tz.trim() === "") return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The host's zone (the process default), or UTC when the runtime does not report one. */
export function hostTimeZone(): string {
  const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return typeof tz === "string" && tz !== "" ? tz : "UTC";
}

/** The configured zone, or the host zone for null/undefined. Throws on an unknown zone. */
export function resolveTimeZone(configured: string | null | undefined): string {
  if (configured === null || configured === undefined) return hostTimeZone();
  if (!isValidTimeZone(configured)) throw new RangeError(`unknown time zone: ${configured}`);
  return configured;
}

// ---------------------------------------------------------------- instants

export function floorMinute(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

export function ceilMinute(ms: number): number {
  return Math.ceil(ms / MINUTE_MS) * MINUTE_MS;
}

/** Wall-clock fields of an instant in tz (second precision). */
export function localParts(ms: number, tz: string): LocalParts {
  const out: LocalParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const p of formatter(tz).formatToParts(ms)) {
    if (p.type in out) out[p.type as keyof LocalParts] = Number(p.value);
  }
  return out;
}

/** UTC offset of tz at an instant, in ms (local = utc + offset). */
export function tzOffsetMs(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function dayKeyOf(year: number, month: number, day: number): DayKey {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/** The local day an instant falls on. */
export function localDayOf(ms: number, tz: string): DayKey {
  const p = localParts(ms, tz);
  return dayKeyOf(p.year, p.month, p.day);
}

/** Local wall hour 0..23 of an instant. */
export function localHourIndex(ms: number, tz: string): number {
  return localParts(ms, tz).hour;
}

// ---------------------------------------------------------------- day keys

function parseDay(day: DayKey): { y: number; m: number; d: number } {
  const match = DAY_RE.exec(day);
  if (match !== null) {
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const t = new Date(Date.UTC(y, m - 1, d));
    if (t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d) {
      return { y, m, d };
    }
  }
  throw new RangeError(`invalid day: ${day}`);
}

export function isDayKey(day: string): boolean {
  try {
    parseDay(day);
    return true;
  } catch {
    return false;
  }
}

/** Calendar arithmetic on day keys (no zone involved). */
export function addDays(day: DayKey, n: number): DayKey {
  const { y, m, d } = parseDay(day);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return dayKeyOf(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Whole calendar days from a to b (b - a). */
export function dayDiff(a: DayKey, b: DayKey): number {
  const p = parseDay(a);
  const q = parseDay(b);
  return Math.round((Date.UTC(q.y, q.m - 1, q.d) - Date.UTC(p.y, p.m - 1, p.d)) / DAY_MS);
}

/** Every day from `from` to `to`, both included; empty when to < from. */
export function daysBetween(from: DayKey, to: DayKey): DayKey[] {
  const n = dayDiff(from, to);
  const out: DayKey[] = [];
  for (let i = 0; i <= n; i++) out.push(addDays(from, i));
  return out;
}

// ---------------------------------------------------------------- local day bounds

const CACHE_MAX = 4096;
const startCache = new Map<string, number>();
const slotCache = new Map<string, readonly HourSlot[]>();

function remember<V>(cache: Map<string, V>, key: string, value: V): V {
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, value);
  return value;
}

function isDayStart(t: number, day: DayKey, tz: string): boolean {
  return localDayOf(t, tz) === day && localDayOf(t - 1000, tz) < day;
}

/**
 * First instant of a local day in tz (UTC ms). Usually local midnight; when midnight is skipped
 * by a DST jump, the first instant that shows the day.
 */
export function dayStartMs(day: DayKey, tz: string): number {
  const key = `${tz}|${day}`;
  const hit = startCache.get(key);
  if (hit !== undefined) return hit;
  const { y, m, d } = parseDay(day);
  const base = Date.UTC(y, m - 1, d);
  let t = base - tzOffsetMs(base, tz);
  t = base - tzOffsetMs(t, tz);
  if (!isDayStart(t, day, tz)) {
    // Midnight does not exist or the guess straddles a transition: search the first second
    // whose local day is >= day. Offsets are within -12 h..+14 h, so base - 15 h shows an
    // earlier day and base + 13 h this day or later.
    let lo = Math.floor((base - 15 * HOUR_MS) / 1000);
    let hi = Math.floor((base + 13 * HOUR_MS) / 1000);
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (localDayOf(mid * 1000, tz) >= day) hi = mid;
      else lo = mid;
    }
    t = hi * 1000;
  }
  return remember(startCache, key, t);
}

/** [startMs, endMs) of a local day; lengthMs is 23 h or 25 h on DST days. */
export function dayBounds(
  day: DayKey,
  tz: string,
): { startMs: number; endMs: number; lengthMs: number } {
  const startMs = dayStartMs(day, tz);
  const endMs = dayStartMs(addDays(day, 1), tz);
  return { startMs, endMs, lengthMs: endMs - startMs };
}

/** Local days that [fromMs, toMs) touches, oldest first; empty for an empty range. */
export function daysTouched(fromMs: number, toMs: number, tz: string): DayKey[] {
  if (!(toMs > fromMs)) return [];
  return daysBetween(localDayOf(fromMs, tz), localDayOf(toMs - 1, tz));
}

/**
 * The day split into wall-hour stretches, in time order: 24 slots on a normal day, 23 on a
 * spring-forward day (the skipped hour is absent), 24 on a fall-back day (the repeated hour is
 * one two-hour slot). A half-hour shift (Lord Howe) gives a 30-minute slot.
 */
export function hourSlots(day: DayKey, tz: string): readonly HourSlot[] {
  const key = `${tz}|${day}`;
  const hit = slotCache.get(key);
  if (hit !== undefined) return hit;
  const { startMs, endMs } = dayBounds(day, tz);
  const slots: HourSlot[] = [];
  let t = startMs;
  while (t < endMs) {
    const next = Math.min(endMs, Math.floor(t / QUARTER_MS) * QUARTER_MS + QUARTER_MS);
    const hour = localHourIndex(t, tz);
    const last = slots[slots.length - 1];
    if (last !== undefined && last.hour === hour) last.endMs = next;
    else slots.push({ hour, startMs: t, endMs: next });
    t = next;
  }
  return remember(slotCache, key, slots);
}

/**
 * First instant of a local wall hour (0..24) on a day: for a skipped hour, the first instant
 * after the jump; for a repeated hour, its first occurrence; 24 is the day's end.
 */
export function wallHourStartMs(day: DayKey, hour: number, tz: string): number {
  for (const s of hourSlots(day, tz)) if (s.hour >= hour) return s.startMs;
  return dayBounds(day, tz).endMs;
}

/** Wall-hour slot (0..23) of an instant on a given local day, or -1 when it is another day. */
export function hourIndexInDay(ms: number, day: DayKey, tz: string): number {
  return localDayOf(ms, tz) === day ? localHourIndex(ms, tz) : -1;
}

/** ms of the intervals (pass a union to avoid double counting) per local wall hour of day. */
export function hourlyMs(intervals: readonly Interval[], day: DayKey, tz: string): number[] {
  const out = new Array<number>(24).fill(0);
  for (const s of hourSlots(day, tz)) {
    for (const i of intervals) {
      const a = Math.max(i.start, s.startMs);
      const b = Math.min(i.end, s.endMs);
      if (b > a) out[s.hour] = (out[s.hour] ?? 0) + (b - a);
    }
  }
  return out;
}

/** Count of instants per local wall hour of day (instants on other days are ignored). */
export function hourlyCount(instants: readonly number[], day: DayKey, tz: string): number[] {
  const out = new Array<number>(24).fill(0);
  for (const t of instants) {
    const h = hourIndexInDay(t, day, tz);
    if (h >= 0) out[h] = (out[h] ?? 0) + 1;
  }
  return out;
}

/** Sum of arr over hours [fromHour, toHour) (0..24). */
export function sumHours(arr: readonly number[], fromHour: number, toHour: number): number {
  let sum = 0;
  for (let h = Math.max(0, fromHour); h < Math.min(24, toHour); h++) sum += arr[h] ?? 0;
  return sum;
}

// ---------------------------------------------------------------- night window (design 4.7)

function checkNight(night: NightWindow): void {
  for (const h of [night.startHour, night.endHour]) {
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new RangeError(`invalid night hour: ${h}`);
  }
}

/** Whether a local wall hour is inside the night window (startHour == endHour: no night). */
export function isNightHour(hour: number, night: NightWindow): boolean {
  checkNight(night);
  const { startHour, endHour } = night;
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

/**
 * Period of an instant and the day it is attributed to. A night that wraps past midnight
 * ([startHour, 24) of D plus [0, endHour) of D+1) belongs to D ("tonight").
 */
export function periodOf(
  ms: number,
  tz: string,
  night: NightWindow,
): { day: DayKey; period: Period } {
  const p = localParts(ms, tz);
  const local = dayKeyOf(p.year, p.month, p.day);
  if (!isNightHour(p.hour, night)) return { day: local, period: "day" };
  const wrapsIntoMorning = night.startHour > night.endHour && p.hour < night.endHour;
  return { day: wrapsIntoMorning ? addDays(local, -1) : local, period: "night" };
}

/**
 * Instants attributed to day D by period. With a wrapping night: day = [D endHour, D startHour),
 * night = [D startHour, D+1 endHour); together they run from D endHour to D+1 endHour.
 */
export function periodBounds(
  day: DayKey,
  tz: string,
  night: NightWindow,
): { day: Interval[]; night: Interval[] } {
  checkNight(night);
  const { startHour, endHour } = night;
  const { startMs, endMs } = dayBounds(day, tz);
  if (startHour === endHour) return { day: [{ start: startMs, end: endMs }], night: [] };
  const nightStart = wallHourStartMs(day, startHour, tz);
  if (startHour > endHour) {
    const nightEnd = wallHourStartMs(addDays(day, 1), endHour, tz);
    return {
      day: [{ start: wallHourStartMs(day, endHour, tz), end: nightStart }],
      night: [{ start: nightStart, end: nightEnd }],
    };
  }
  const nightEnd = wallHourStartMs(day, endHour, tz);
  return {
    day: [
      { start: startMs, end: nightStart },
      { start: nightEnd, end: endMs },
    ].filter((i) => i.end > i.start),
    night: [{ start: nightStart, end: nightEnd }],
  };
}
