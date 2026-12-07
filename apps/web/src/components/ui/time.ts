// Pure relative-time formatting plus one shared "now" store per tick interval. Local time,
// 24 h clock, English labels built by hand so output does not depend on the runtime locale.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Differences under this read as "now" (either direction, absorbs clock skew). */
const NOW_WINDOW = 45_000;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const pad = (n: number) => String(n).padStart(2, "0");

/** "14:05" in local time. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local midnight of the day holding `ms`. */
function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Whole calendar days from the day of `ms` to the day of `nowMs` (DST safe). */
function calendarDaysBetween(ms: number, nowMs: number): number {
  return Math.round((startOfDay(nowMs) - startOfDay(ms)) / DAY);
}

/** Absolute label: "Mon 14:05" within the past week, "12 Mar 14:05", "12 Mar 2025" another year. */
export function formatAbsolute(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const days = calendarDaysBetween(ms, nowMs);
  if (days === 0) return `today ${formatClock(ms)}`;
  if (days === 1) return `yesterday ${formatClock(ms)}`;
  if (days > 1 && days < 7) return `${WEEKDAYS[d.getDay()]} ${formatClock(ms)}`;
  const date = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (d.getFullYear() !== new Date(nowMs).getFullYear()) return `${date} ${d.getFullYear()}`;
  return `${date} ${formatClock(ms)}`;
}

/**
 * Short relative label for `ms` seen at `nowMs`: "now", "2 min ago", "3 h ago" (same day),
 * "yesterday 14:05", "Mon 14:05", "12 Mar 14:05"; future times read "in 5 min" within the hour.
 */
export function relativeTime(ms: number, nowMs: number): string {
  const diff = nowMs - ms;
  if (Math.abs(diff) < NOW_WINDOW) return "now";
  if (diff < 0) {
    if (-diff < HOUR) return `in ${Math.max(1, Math.round(-diff / MINUTE))} min`;
    return formatAbsolute(ms, nowMs);
  }
  if (diff < HOUR) return `${Math.max(1, Math.floor(diff / MINUTE))} min ago`;
  if (calendarDaysBetween(ms, nowMs) === 0) return `${Math.floor(diff / HOUR)} h ago`;
  return formatAbsolute(ms, nowMs);
}

/** Accepts epoch ms, an ISO string or a Date; NaN for unparseable input. */
export function toMs(at: number | string | Date): number {
  if (typeof at === "number") return at;
  if (at instanceof Date) return at.getTime();
  return Date.parse(at);
}

// ---- shared ticking clock -------------------------------------------------------------------

interface NowStore {
  now: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
}

const stores = new Map<number, NowStore>();

function hidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

/** One store per interval: ticks while it has subscribers and the page is visible. */
export function nowStore(intervalMs: number): NowStore {
  const existing = stores.get(intervalMs);
  if (existing) return existing;

  const emit = () => {
    store.now = Date.now();
    for (const l of store.listeners) l();
  };
  const start = () => {
    if (store.timer === null && !hidden()) store.timer = setInterval(emit, intervalMs);
  };
  const stop = () => {
    if (store.timer !== null) clearInterval(store.timer);
    store.timer = null;
  };
  const onVisibility = () => {
    if (hidden()) {
      stop();
    } else {
      emit();
      start();
    }
  };

  const store: NowStore = {
    now: Date.now(),
    listeners: new Set(),
    timer: null,
    subscribe(listener) {
      store.listeners.add(listener);
      if (store.listeners.size === 1) {
        store.now = Date.now();
        start();
        if (typeof document !== "undefined") {
          document.addEventListener("visibilitychange", onVisibility);
        }
      }
      return () => {
        store.listeners.delete(listener);
        if (store.listeners.size === 0) {
          stop();
          if (typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", onVisibility);
          }
        }
      };
    },
    getSnapshot() {
      // Idle stores catch up lazily so a first render is never a whole interval stale.
      if (store.listeners.size === 0 && Date.now() - store.now >= intervalMs) {
        store.now = Date.now();
      }
      return store.now;
    },
  };
  stores.set(intervalMs, store);
  return store;
}
