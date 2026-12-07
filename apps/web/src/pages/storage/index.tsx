// Storage: volume gauge with the free-space threshold, per-camera usage and rate, daily stacked
// bars for the last 30 days, projected days left and the last retention run, and the retention
// tiers report (footage per camera by tier, an estimate of how long each camera keeps footage,
// the tier the free-space guard last reached, the summariser backlog). Refreshed by the
// SSE storage.updated event (keys under ["storage"]). Phones: summary tiles two to a row and the
// per-camera table as one card per camera (Storage.module.css).
import {
  apiRoutes,
  RETENTION_TIERS,
  type RetentionTier,
  retentionTierRank,
  type Storage,
  type StorageDailyEntry,
  type StorageTiers,
} from "@doggodash/shared/api";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { camerasQuery } from "../../api/queries.js";
import { describeProfile } from "../settings/RetentionFields.js";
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

export const storageTiersQuery = () =>
  queryOptions({
    queryKey: [...queryKeys.storage.all(), "tiers"] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.storage.tiers, { query: {}, signal }),
    refetchInterval: 5 * 60_000,
  });

export const TIER_LABELS: Record<RetentionTier, string> = {
  quiet: "Quiet",
  motion: "Motion",
  active: "Active objects",
  dog: "Dog events",
  pinned: "Pinned",
};

/** What each tier holds, for the legend. */
const TIER_HELP: Record<RetentionTier, string> = {
  quiet: "nothing moved",
  motion: "movement, or not analysed yet",
  active: "a person or animal moved",
  dog: "dog events and barking",
  pinned: "saved and labelled moments",
};

const TIER_COLORS: Record<RetentionTier, string> = {
  quiet: "var(--text-muted)",
  motion: "var(--accent)",
  active: "var(--ok)",
  dog: "var(--warn)",
  pinned: "var(--danger)",
};

type TierCamera = StorageTiers["cameras"][number];

/** Bytes per tier in RETENTION_TIERS order (missing tiers are 0). */
export function tierBytes(camera: TierCamera): number[] {
  const byTier = new Map(camera.tiers.map((t) => [t.tier, t.bytes]));
  return RETENTION_TIERS.map((tier) => byTier.get(tier) ?? 0);
}

/** "about 23 days", rounded down; null projection: not enough data. */
export function formatProjection(days: number | null): string {
  if (days === null) return "not enough data yet";
  const whole = Math.floor(days);
  return `about ${whole} ${whole === 1 ? "day" : "days"}`;
}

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
  const tiers = useQuery(storageTiersQuery());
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
                ? `${formatDateTime(s.lastRetentionRun.atMs)}: deleted ${s.lastRetentionRun.deletedSegments} segments, freed ${formatBytes(s.lastRetentionRun.freedBytes)}${s.lastRetentionRun.guardTier ? `; low disk space reached ${TIER_LABELS[s.lastRetentionRun.guardTier].toLowerCase()} footage` : ""}`
                : "never"}
            </dd>
          </div>
          {s.summariserBacklog != null && (
            <div className={styles["tile"]}>
              <dt>Waiting to be sorted</dt>
              <dd>
                {s.summariserBacklog} {s.summariserBacklog === 1 ? "segment" : "segments"}
              </dd>
            </div>
          )}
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

      <section className={styles["card"]} aria-label="Footage by tier">
        <h2>Footage by tier</h2>
        {tiers.isPending && <p className={styles["muted"]}>Loading tiers…</p>}
        {tiers.isError && (
          <p className={styles["error"]}>Could not load the tiers: {errorMessage(tiers.error)}</p>
        )}
        {tiers.data && <TiersReport report={tiers.data} nameOf={nameOf} />}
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

function TiersReport({ report, nameOf }: { report: StorageTiers; nameOf(id: string): string }) {
  const guard = report.guard;
  const unsummarised = report.cameras.reduce((sum, c) => sum + c.unsummarised.segments, 0);
  return (
    <>
      <p className={styles["muted"]}>
        Each recording is sorted by what happened in it. Higher tiers are kept longer, and when the
        disk runs low the lowest tier is deleted first.
      </p>
      <ul className={styles["tierLegend"]}>
        {RETENTION_TIERS.map((tier) => (
          <li key={tier}>
            <i style={{ background: TIER_COLORS[tier] }} /> <strong>{TIER_LABELS[tier]}</strong>:{" "}
            {TIER_HELP[tier]}
          </li>
        ))}
      </ul>
      {report.cameras.length === 0 ? (
        <p className={styles["muted"]}>No footage yet.</p>
      ) : (
        <table className={styles["table"]}>
          <thead>
            <tr>
              <th>Camera</th>
              {RETENTION_TIERS.map((tier) => (
                <th key={tier}>{TIER_LABELS[tier]}</th>
              ))}
              <th>Kept for (estimate)</th>
            </tr>
          </thead>
          <tbody>
            {report.cameras.map((c) => {
              const bytes = tierBytes(c);
              const total = bytes.reduce((a, b) => a + b, 0);
              return (
                <tr key={c.cameraId}>
                  <td className={styles["rowTitle"]}>
                    <span>{nameOf(c.cameraId)}</span>
                    <small className={styles["tierRule"]}>{describeProfile(c.profile)}</small>
                    <div className={styles["tierBar"]} aria-hidden="true">
                      {total > 0 &&
                        bytes.map((b, i) => {
                          const tier = RETENTION_TIERS[i] as RetentionTier;
                          return b > 0 ? (
                            <span
                              key={tier}
                              style={{
                                width: `${(b / total) * 100}%`,
                                background: TIER_COLORS[tier],
                              }}
                            />
                          ) : null;
                        })}
                    </div>
                  </td>
                  {RETENTION_TIERS.map((tier, i) => (
                    <td key={tier} data-label={TIER_LABELS[tier]}>
                      {formatBytes(bytes[i] ?? 0)}
                    </td>
                  ))}
                  <td data-label="Kept for (estimate)">{formatProjection(c.projectedDays)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className={styles["muted"]}>
        "Kept for" is an estimate from the last 7 days of recording and each camera's retention
        rules; it shrinks when cameras record more or the disk is shared.
        {unsummarised > 0 &&
          ` ${unsummarised} recent ${unsummarised === 1 ? "segment is" : "segments are"} not sorted yet and count as motion.`}
      </p>
      <p
        className={
          guard.reachedTier && retentionTierRank(guard.reachedTier) >= retentionTierRank("dog")
            ? styles["error"]
            : styles["muted"]
        }
      >
        {guard.reachedTier
          ? `Low disk space last deleted ${TIER_LABELS[guard.reachedTier].toLowerCase()} footage${guard.atMs !== null ? ` (${formatDateTime(guard.atMs)})` : ""}.`
          : "Low disk space has not deleted any footage since the server started."}
      </p>
    </>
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
