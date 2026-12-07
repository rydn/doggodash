// The storage page's "Recording activity" card: the last 7 or 30 local days (the stats timezone)
// per camera as day columns stacked by retention tier (inline SVG, with a visually hidden table
// for screen readers), the hours with activity against the quiet hours, and how much footage the
// summariser has not sorted yet. GET /api/summaries/recording-days, kept under ["storage"] so the
// SSE storage.updated event refreshes it.
import {
  apiRoutes,
  RETENTION_TIERS,
  type RecordingActivityDay,
  type RecordingActivityDays,
  type TierMs,
} from "@doggodash/shared/api";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { SegmentedControl } from "../../components/ui/index.js";
import { localDayKey } from "../timeline/timeline-math.js";
import { formatDuration } from "./format.js";
import styles from "./Storage.module.css";
import { TIER_COLORS, TIER_LABELS } from "./tier-style.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const RECORDING_ACTIVITY_RANGES = [7, 30] as const;
export type RecordingActivityRange = (typeof RECORDING_ACTIVITY_RANGES)[number];

export const recordingActivityDaysQuery = (days: number) =>
  queryOptions({
    queryKey: [...queryKeys.storage.all(), "recording-days", days] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.summaries.days, { query: { days }, signal }),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });

/** Today's day key (YYYY-MM-DD) in `timeZone`; the browser's own day if the zone is unknown. */
export function dayKeyIn(timeZone: string, nowMs: number): string {
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(nowMs);
  } catch {
    return localDayKey(nowMs);
  }
}

/** The last `count` day keys up to today in `timeZone`, oldest first (calendar math, DST safe). */
export function lastDayKeys(timeZone: string, nowMs: number, count: number): string[] {
  const [y, m, d] = dayKeyIn(timeZone, nowMs).split("-").map(Number) as [number, number, number];
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push(new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
  }
  return out;
}

export interface DayCell {
  day: string;
  recordedMs: number;
  unsummarisedMs: number;
  tierMs: TierMs;
}

export interface CameraDays {
  cameraId: string;
  /** One cell per day key, empty days included. */
  cells: DayCell[];
}

const EMPTY_TIERS: TierMs = { quiet: 0, motion: 0, active: 0, dog: 0, pinned: 0 };

/** Per camera (first-seen order) one cell per day of `dayKeys`; days the server left out are 0. */
export function recordingDayGrid(
  days: readonly RecordingActivityDay[],
  dayKeys: readonly string[],
): CameraDays[] {
  const cameraIds = [...new Set(days.map((d) => d.cameraId))];
  const byKey = new Map(days.map((d) => [`${d.cameraId}/${d.day}`, d]));
  return cameraIds.map((cameraId) => ({
    cameraId,
    cells: dayKeys.map((day) => {
      const row = byKey.get(`${cameraId}/${day}`);
      return {
        day,
        recordedMs: row?.recordedMs ?? 0,
        unsummarisedMs: row?.unsummarisedMs ?? 0,
        tierMs: row?.tierMs ?? EMPTY_TIERS,
      };
    }),
  }));
}

export interface ActivityTotals {
  /** Footage ranked active, dog or pinned. */
  activeMs: number;
  /** Footage ranked motion (movement only, or not sorted yet). */
  motionMs: number;
  quietMs: number;
  unsummarisedMs: number;
}

export function activityTotals(days: readonly RecordingActivityDay[]): ActivityTotals {
  const out: ActivityTotals = { activeMs: 0, motionMs: 0, quietMs: 0, unsummarisedMs: 0 };
  for (const d of days) {
    out.activeMs += d.tierMs.active + d.tierMs.dog + d.tierMs.pinned;
    out.motionMs += d.tierMs.motion;
    out.quietMs += d.tierMs.quiet;
    out.unsummarisedMs += d.unsummarisedMs;
  }
  return out;
}

/** Whole hours ("22 h"), or minutes under an hour ("40 min", "0 min"). */
export function formatHours(ms: number): string {
  if (ms < HOUR_MS) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / HOUR_MS)} h`;
}

/** "Last 7 days: 22 h with activity, 30 h movement only, 140 h quiet." */
export function activitySentence(range: number, totals: ActivityTotals): string {
  return `Last ${range} days: ${formatHours(totals.activeMs)} with activity, ${formatHours(totals.motionMs)} movement only, ${formatHours(totals.quietMs)} quiet.`;
}

export function RecordingActivityCard({ nameOf }: { nameOf(id: string): string }) {
  const [range, setRange] = useState<RecordingActivityRange>(7);
  const query = useQuery(recordingActivityDaysQuery(range));
  return (
    <section className={styles["card"]} aria-label="Recording activity">
      <h2>Recording activity</h2>
      <SegmentedControl
        label="Days shown"
        value={String(range) as `${RecordingActivityRange}`}
        options={RECORDING_ACTIVITY_RANGES.map((r) => ({
          value: String(r) as `${RecordingActivityRange}`,
          label: `${r} days`,
        }))}
        onChange={(v) => setRange(Number(v) as RecordingActivityRange)}
      />
      {query.isPending && <p className={styles["muted"]}>Loading recording activity…</p>}
      {query.isError && (
        <p className={styles["muted"]}>
          Recording activity is not available: {errorMessage(query.error)}
        </p>
      )}
      {query.data && <ActivityReport report={query.data} range={range} nameOf={nameOf} />}
    </section>
  );
}

const COL_W = 10;
const COL_GAP = 2;
const ROW_H = 40;

function ActivityReport({
  report,
  range,
  nameOf,
}: {
  report: RecordingActivityDays;
  range: number;
  nameOf(id: string): string;
}) {
  const keys = lastDayKeys(report.timezone, Date.now(), range);
  const grid = recordingDayGrid(report.days, keys);
  const totals = activityTotals(report.days);
  if (grid.length === 0) return <p className={styles["muted"]}>Nothing recorded in these days.</p>;
  return (
    <>
      <p>{activitySentence(range, totals)}</p>
      {grid.map((camera) => (
        <figure key={camera.cameraId} className={styles["activityRow"]}>
          <figcaption>{nameOf(camera.cameraId)}</figcaption>
          <svg
            viewBox={`0 0 ${keys.length * COL_W} ${ROW_H}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {camera.cells.map((cell, i) => {
              let y = ROW_H;
              return (
                <g key={cell.day}>
                  <title>{`${cell.day}: ${formatHours(cell.recordedMs)} recorded`}</title>
                  <rect
                    x={i * COL_W}
                    y={0}
                    width={COL_W - COL_GAP}
                    height={ROW_H}
                    className={styles["activityDay"]}
                  />
                  {RETENTION_TIERS.map((tier) => {
                    const h = Math.min(ROW_H, (cell.tierMs[tier] / DAY_MS) * ROW_H);
                    if (h <= 0) return null;
                    y -= h;
                    return (
                      <rect
                        key={tier}
                        x={i * COL_W}
                        y={Math.max(0, y)}
                        width={COL_W - COL_GAP}
                        height={h}
                        fill={TIER_COLORS[tier]}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
          <div className={styles["activityAxis"]} aria-hidden="true">
            <span>{keys[0]}</span>
            <span>{keys[keys.length - 1]}</span>
          </div>
        </figure>
      ))}
      <table className="visually-hidden">
        <caption>Recorded footage per camera and day, by tier</caption>
        <thead>
          <tr>
            <th>Camera</th>
            <th>Day</th>
            <th>Recorded</th>
            {RETENTION_TIERS.map((tier) => (
              <th key={tier}>{TIER_LABELS[tier]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.flatMap((camera) =>
            camera.cells.map((cell) => (
              <tr key={`${camera.cameraId}/${cell.day}`}>
                <td>{nameOf(camera.cameraId)}</td>
                <td>{cell.day}</td>
                <td>{formatDuration(cell.recordedMs)}</td>
                {RETENTION_TIERS.map((tier) => (
                  <td key={tier}>{formatDuration(cell.tierMs[tier])}</td>
                ))}
              </tr>
            )),
          )}
        </tbody>
      </table>
      <p className={styles["muted"]}>
        Columns are one day each, full height is 24 hours, coloured by tier as in "Footage by tier".
        {totals.unsummarisedMs > 0 &&
          ` ${formatHours(totals.unsummarisedMs)} of footage is not sorted yet and counts as motion until it is.`}
      </p>
    </>
  );
}
