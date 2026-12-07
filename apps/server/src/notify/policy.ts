// Outbox rules (design-2): retry with backoff up to 10 attempts, the same dedupe key is not sent
// again within 30 min, per-kind toggles from Settings, rows kept 90 days.
import {
  type NotificationKind,
  type NotifyToggles,
  notificationKindSchema,
} from "@doggodash/shared";

export const MAX_ATTEMPTS = 10;
export const DEDUPE_WINDOW_MS = 30 * 60_000;
export const RETRY_BASE_MS = 5_000;
export const RETRY_MAX_MS = 10 * 60_000;
/** Unsent rows older than this are not tried any more (a stale alert helps nobody). */
export const SEND_MAX_AGE_MS = 24 * 60 * 60_000;
export const KEEP_MS = 90 * 24 * 60 * 60_000;

/**
 * Reasons a row is stored but never sent. Such rows have attempts = 0 and error set, which is
 * how the outbox query tells them from pending rows (attempts = 0, error null) and from failed
 * attempts (attempts > 0).
 */
export const SKIP_NOT_CONFIGURED = "not sent: ntfy is not configured";
export const SKIP_DISABLED = "not sent: turned off in settings";
export const SKIP_RATE_LIMITED = "not sent: too many alerts in the last hour";

/** "30 min", "24 h" for the window a dedupe key is held for. */
function windowLabel(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min >= 60 && min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}
export const skipDuplicate = (id: number, windowMs: number = DEDUPE_WINDOW_MS) =>
  `not sent: the same alert went out less than ${windowLabel(windowMs)} ago (#${id})`;

/** Delay after the n-th failed attempt (n >= 1): 5 s, 10 s, 20 s ... capped at 10 min. */
export function retryDelayMs(failedAttempts: number): number {
  if (failedAttempts <= 0) return 0;
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failedAttempts - 1));
}

/**
 * When a pending row is due. The schema has no last-attempt column, so the schedule is derived
 * from the creation time and the number of attempts (attempts run when due, so this tracks the
 * real attempt times closely and survives restarts).
 */
export function nextAttemptDueMs(tsMs: number, attempts: number): number {
  let due = tsMs;
  for (let n = 1; n <= attempts; n++) due += retryDelayMs(n);
  return due;
}

/** The Settings toggle that gates a kind; null for kinds that always go out. */
export function toggleFor(kind: NotificationKind): keyof NotifyToggles | null {
  switch (kind) {
    case "camera_offline":
    case "camera_online":
      return "cameraOffline";
    case "disk_low":
      return "diskLow";
    case "recorder_degraded":
    case "recording_stalled":
      return "recorderDegraded";
    case "stats_anomaly":
      return "anomalies";
    case "long_bark":
      return "longBark";
    case "unknown_animal":
      return "unknownAnimal";
    case "daily_digest":
      return "dailyDigest";
    default:
      return null;
  }
}

/** Every kind that shares a Settings toggle (the rate limit counts them together). */
export function kindsForToggle(toggle: keyof NotifyToggles): NotificationKind[] {
  return notificationKindSchema.options.filter((kind) => toggleFor(kind) === toggle);
}

/** ntfy tags (shown as emoji where they match a shortcode) per kind. */
export function tagsFor(kind: NotificationKind): string[] {
  switch (kind) {
    case "camera_offline":
    case "recording_stalled":
    case "go2rtc_crashloop":
      return ["warning", kind];
    case "camera_online":
      return ["white_check_mark", kind];
    case "volume_missing":
    case "disk_low":
    case "backup_failed":
      return ["floppy_disk", kind];
    case "recorder_degraded":
      return ["warning", kind];
    case "stats_anomaly":
      return ["chart_with_upwards_trend"];
    case "long_bark":
      return ["dog", "loud_sound"];
    case "unknown_animal":
      return ["eyes"];
    case "daily_digest":
      return ["dog", "spiral_notepad"];
    default:
      return [kind];
  }
}

/** Human duration for message bodies: "45 s", "12 min", "3 h 5 min". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest === 0 ? `${h} h` : `${h} h ${rest} min`;
}
