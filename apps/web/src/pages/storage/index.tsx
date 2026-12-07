// Storage: volume gauge with the free-space threshold, per-camera usage and rate, daily stacked
// bars for the last 30 days, projected days left and the last retention run. Refreshed by the
// SSE storage.updated event (keys under ["storage"]). Phones: summary tiles two to a row and the
// per-camera table as one card per camera (Storage.module.css).
import { apiRoutes, type Storage, type StorageDailyEntry } from "@doggodash/shared/api";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { camerasQuery } from "../../api/queries.js";
import { formatBytes, formatDateTime } from "./format.js";
import styles from "./Storage.module.css";

export const DAILY_DAYS = 30;

export const storageSummaryQuery = () =>
  queryOptions({
    queryKey: [...queryKeys.storage.all(), "summary"] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.storage.summary, { signal }),
    refetchInterval: 5 * 60_000,
  });

export const storageDailyQuery = (days: number) =>
  queryOptions({
    queryKey: [...queryKeys.storage.all(), "daily", days] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.storage.daily, { query: { days }, signal }),
  });

export interface DayStack {
  day: string;
  total: number;
  parts: { cameraId: string; bytes: number }[];
}

/** UTC day keys of the last `days` days, oldest first, ending at the day of `nowMs`. */
export function lastUtcDays(nowMs: number, days: number): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    out.push(new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10));
  }
  return out;
}

/** One stack per day (missing days are empty), parts in `cameraIds` order. */
export function dailyStacks(
  entries: readonly StorageDailyEntry[],
  cameraIds: readonly string[],
  days: readonly string[],
): DayStack[] {
  const byKey = new Map(entries.map((e) => [`${e.day}/${e.cameraId}`, e.bytes]));
  return days.map((day) => {
    const parts = cameraIds.map((cameraId) => ({
      cameraId,
      bytes: byKey.get(`${day}/${cameraId}`) ?? 0,
    }));
    return { day, parts, total: parts.reduce((sum, p) => sum + p.bytes, 0) };
  });
}

/** Used share of the volume and where the guard threshold sits, both 0..1; null if unmounted. */
export function volumeShares(storage: Storage): { used: number; threshold: number } | null {
  const { totalBytes, freeBytes } = storage.volume;
  if (totalBytes === null || freeBytes === null || totalBytes === 0) return null;
  return {
    used: (totalBytes - freeBytes) / totalBytes,
    threshold: Math.min(1, Math.max(0, 1 - storage.thresholdBytes / totalBytes)),
  };
}

const SERIES = ["var(--accent)", "var(--ok)", "var(--warn)", "var(--danger)", "var(--text-muted)"];

export function StoragePage() {
  const summary = useQuery(storageSummaryQuery());
  const daily = useQuery(storageDailyQuery(DAILY_DAYS));
  const cameras = useQuery(camerasQuery());
  const nameOf = (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id;

  if (summary.isPending) return <p className={styles["muted"]}>Loading storage…</p>;
  if (summary.isError) {
    return (
      <p role="alert" className={styles["error"]}>
        Could not load storage: {errorMessage(summary.error)}
      </p>
    );
  }
  const s = summary.data;
  const shares = volumeShares(s);
  const cameraIds = [
    ...new Set([...s.cameras.map((c) => c.cameraId), ...(daily.data ?? []).map((e) => e.cameraId)]),
  ];

  return (
    <div className={styles["page"]}>
      <h1>Storage</h1>

      <section className={styles["card"]} aria-label="Volume">
        <h2>Recordings volume</h2>
        {!s.volume.mounted || !shares ? (
          <p role="alert" className={styles["error"]}>
            The recordings volume is not mounted. Recording is paused until it is back.
          </p>
        ) : (
          <>
            <meter
              className="visually-hidden"
              aria-label="Volume used"
              min={0}
              max={100}
              value={Math.round(shares.used * 100)}
            />
            <div className={styles["gauge"]} aria-hidden="true">
              <div
                className={
                  shares.used >= shares.threshold ? styles["gaugeFillLow"] : styles["gaugeFill"]
                }
                style={{ width: `${shares.used * 100}%` }}
              />
              <div
                className={styles["threshold"]}
                style={{ left: `${shares.threshold * 100}%` }}
                title="Free-space guard threshold"
              />
            </div>
            <p>
              {formatBytes(s.volume.freeBytes)} free of {formatBytes(s.volume.totalBytes)} (
              {Math.round(shares.used * 100)}% used). The oldest footage is deleted when less than{" "}
              {formatBytes(s.thresholdBytes)} is free.
            </p>
          </>
        )}
        <dl className={styles["tiles"]}>
          <div className={styles["tile"]}>
            <dt>Retention</dt>
            <dd>{s.retentionDays} days</dd>
          </div>
          <div className={styles["tile"]}>
            <dt>Projected days left</dt>
            <dd>
              {s.projectedDaysLeft === null
                ? "not enough data yet"
                : `${Math.floor(s.projectedDaysLeft)} days`}
            </dd>
          </div>
          <div className={`${styles["tile"]} ${styles["tileWide"]}`}>
            <dt>Last retention run</dt>
            <dd>
              {s.lastRetentionRun
                ? `${formatDateTime(s.lastRetentionRun.atMs)}: deleted ${s.lastRetentionRun.deletedSegments} segments, freed ${formatBytes(s.lastRetentionRun.freedBytes)}`
                : "never"}
            </dd>
          </div>
        </dl>
      </section>

      <section className={styles["card"]} aria-label="Cameras">
        <h2>Per camera</h2>
        <table className={styles["table"]}>
          <thead>
            <tr>
              <th>Camera</th>
              <th>Footage</th>
              <th>GB/day (7 d)</th>
              <th>Oldest</th>
            </tr>
          </thead>
          <tbody>
            {s.cameras.map((c) => (
              <tr key={c.cameraId}>
                <td className={styles["rowTitle"]}>{nameOf(c.cameraId)}</td>
                <td data-label="Footage">{formatBytes(c.bytes)}</td>
                <td data-label="GB/day (7 d)">{c.gbPerDay7d.toFixed(1)}</td>
                <td data-label="Oldest">{formatDateTime(c.oldestMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className={styles["card"]} aria-label="Daily usage">
        <h2>Daily usage, last {DAILY_DAYS} days (UTC)</h2>
        {daily.isError && <p className={styles["error"]}>{errorMessage(daily.error)}</p>}
        {daily.data && (
          <DailyBars
            stacks={dailyStacks(daily.data, cameraIds, lastUtcDays(Date.now(), DAILY_DAYS))}
            cameraIds={cameraIds}
            nameOf={nameOf}
          />
        )}
      </section>
    </div>
  );
}

function DailyBars({
  stacks,
  cameraIds,
  nameOf,
}: {
  stacks: DayStack[];
  cameraIds: string[];
  nameOf(id: string): string;
}) {
  const max = Math.max(1, ...stacks.map((s) => s.total));
  const H = 120;
  const barW = 100 / stacks.length;
  return (
    <figure className={styles["chart"]}>
      <svg
        viewBox={`0 0 100 ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="Bytes recorded per day"
      >
        {stacks.map((stack, i) => {
          let y = H;
          return (
            <g key={stack.day}>
              <title>{`${stack.day}: ${formatBytes(stack.total)}`}</title>
              {stack.parts.map((p, j) => {
                const h = (p.bytes / max) * H;
                y -= h;
                return (
                  <rect
                    key={p.cameraId}
                    x={i * barW + barW * 0.1}
                    y={y}
                    width={barW * 0.8}
                    height={h}
                    fill={SERIES[j % SERIES.length]}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>
      <figcaption className={styles["legend"]}>
        {cameraIds.map((id, j) => (
          <span key={id}>
            <i style={{ background: SERIES[j % SERIES.length] }} /> {nameOf(id)}
          </span>
        ))}
        <span className={styles["muted"]}>max {formatBytes(max)}/day</span>
      </figcaption>
    </figure>
  );
}
