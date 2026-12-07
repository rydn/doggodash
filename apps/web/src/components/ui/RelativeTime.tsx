import { useSyncExternalStore } from "react";
import { formatAbsolute, nowStore, relativeTime, toMs } from "./time.js";

/**
 * The current time in ms, re-rendering every `intervalMs`. All callers with the same interval
 * share one timer, which pauses while the page is hidden.
 */
export function useNow(intervalMs = 30_000): number {
  const store = nowStore(intervalMs);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export interface RelativeTimeProps {
  /** Epoch ms, ISO string or Date. */
  at: number | string | Date;
  intervalMs?: number;
  className?: string | undefined;
}

/** `<time>` showing "2 min ago" and friends, with the absolute time as its tooltip. */
export function RelativeTime({ at, intervalMs, className }: RelativeTimeProps) {
  const now = useNow(intervalMs);
  const ms = toMs(at);
  if (Number.isNaN(ms)) return <time className={className}>unknown</time>;
  return (
    <time
      dateTime={new Date(ms).toISOString()}
      title={formatAbsolute(ms, now)}
      className={className}
    >
      {relativeTime(ms, now)}
    </time>
  );
}
