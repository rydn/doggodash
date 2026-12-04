// Day and hour maths in the stats timezone (stats.timezone, resolved by the server and returned
// by /api/stats/status). Rollup days, hourly arrays and day links are in that zone, which may
// differ from the browser's. Pure: Intl only, mirrors apps/server/src/stats/time.ts.

const HOUR_MS = 3_600_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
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

/** The browser's zone (UTC when the runtime does not report one). */
export function browserTimeZone(): string {
  const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return typeof tz === "string" && tz !== "" ? tz : "UTC";
}

export function isTimeZone(tz: string): boolean {
  if (tz.trim() === "") return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The stats zone when this browser knows it, else the browser's own. */
export function usableTimeZone(tz: string | null | undefined): string {
  return tz != null && isTimeZone(tz) ? tz : browserTimeZone();
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Wall-clock fields of an instant in tz (second precision). */
export function localParts(ms: number, tz: string): LocalParts {
  const out: LocalParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const p of formatter(tz).formatToParts(ms)) {
    if (p.type in out) out[p.type as keyof LocalParts] = Number(p.value);
  }
  return out;
}

function tzOffsetMs(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return (
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
  );
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** The local day (YYYY-MM-DD) of an instant in tz. */
export function localDayIn(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

/** The local wall hour 0..23 of an instant in tz (the index into a day's hourly arrays). */
export function localHourIn(ms: number, tz: string): number {
  return localParts(ms, tz).hour;
}

/**
 * First instant of local day `day` in tz: usually midnight; when a DST jump skips midnight, the
 * first instant that shows the day.
 */
export function dayStartMs(day: string, tz: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const base = Date.UTC(y, m - 1, d);
  let t = base - tzOffsetMs(base, tz);
  t = base - tzOffsetMs(t, tz);
  if (localDayIn(t, tz) === day && localDayIn(t - 1000, tz) < day) return t;
  // Offsets are within -12 h..+14 h: base - 15 h shows an earlier day, base + 13 h this day or
  // later. Search the first second that shows `day` or later.
  let lo = Math.floor((base - 15 * HOUR_MS) / 1000);
  let hi = Math.floor((base + 13 * HOUR_MS) / 1000);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (localDayIn(mid * 1000, tz) >= day) hi = mid;
    else lo = mid;
  }
  return hi * 1000;
}

/**
 * A Date whose browser-local fields show the wall clock of `ms` in tz (uPlot's `tzDate`, so the
 * time axis and legend read in the stats zone).
 */
export function zonedDate(ms: number, tz: string): Date {
  const p = localParts(ms, tz);
  const ms3 = ((ms % 1000) + 1000) % 1000;
  return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, ms3);
}
