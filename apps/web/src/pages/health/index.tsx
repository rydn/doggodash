// System health: supervised processes (state, restarts, recent log lines), the analytics daemon,
// the behaviour model and the local VLM, a 24 h minute strip of stream health per camera and stream, and the notifications list
// (refreshed by the SSE notification.created event). Phones: the process and per-camera tables
// turn into one card per row (data-label cells, Storage.module.css) and the cards stack.
import {
  apiRoutes,
  type ProcessStatus,
  type StreamHealthEntry,
  type StreamHealthState,
} from "@doggodash/shared/api";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { Fragment } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { camerasQuery } from "../../api/queries.js";
import { formatBytes, formatDateTime, formatDuration } from "../storage/format.js";
import common from "../storage/Storage.module.css";
import { AnalyticsCard } from "./AnalyticsCard.js";
import styles from "./Health.module.css";
import { ModelsCard } from "./ModelsCard.js";
import { StatsCard } from "./StatsCard.js";

const MINUTE_MS = 60_000;
const STRIP_SPAN_MS = 24 * 60 * MINUTE_MS;
export const NOTIFICATIONS_LIMIT = 50;

export const healthKeys = {
  status: () => queryKeys.system.status(),
  streams: (cameraId: string) => [...queryKeys.system.streamHealth(), cameraId] as const,
};

export const systemStatusQuery = () =>
  queryOptions({
    queryKey: healthKeys.status(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.system.status, { signal }),
    refetchInterval: 10_000,
  });

export const streamHealthQuery = (cameraId: string) =>
  queryOptions({
    queryKey: healthKeys.streams(cameraId),
    queryFn: ({ signal }) => {
      const to = Date.now();
      return apiRequest(apiRoutes.system.streamHealth, {
        query: { cameraId, from: to - STRIP_SPAN_MS, to },
        signal,
      });
    },
    refetchInterval: 60_000,
  });

export const notificationsQuery = () =>
  queryOptions({
    queryKey: queryKeys.system.notifications(),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.system.notifications, { query: { limit: NOTIFICATIONS_LIMIT }, signal }),
  });

export type StripState = StreamHealthState | "none";

export interface HealthRun {
  startMs: number;
  endMs: number;
  state: StripState;
}

/**
 * Consecutive minutes of one stream with the same state merged into runs over [fromMs, toMs)
 * (minute aligned). Minutes without a heartbeat (server down) are "none".
 */
export function healthRuns(
  entries: readonly StreamHealthEntry[],
  kind: StreamHealthEntry["kind"],
  fromMs: number,
  toMs: number,
): HealthRun[] {
  const byMinute = new Map<number, StreamHealthState>();
  for (const e of entries) if (e.kind === kind) byMinute.set(e.minuteMs, e.state);
  const start = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS;
  const runs: HealthRun[] = [];
  for (let m = start; m < toMs; m += MINUTE_MS) {
    const state = byMinute.get(m) ?? "none";
    const last = runs[runs.length - 1];
    if (last && last.state === state) last.endMs = m + MINUTE_MS;
    else runs.push({ startMs: m, endMs: m + MINUTE_MS, state });
  }
  return runs;
}

const STATE_COLORS: Record<StripState, string> = {
  online: "var(--ok)",
  degraded: "var(--warn)",
  offline: "var(--danger)",
  idle: "var(--text-muted)",
  none: "var(--surface-2)",
};

const PROCESS_TONE: Record<ProcessStatus["state"], string> = {
  running: "ok",
  starting: "muted",
  stopping: "muted",
  stopped: "muted",
  backoff: "warn",
  failed: "bad",
};

export function HealthPage() {
  const status = useQuery(systemStatusQuery());
  const cameras = useQuery(camerasQuery());
  const notifications = useQuery(notificationsQuery());

  return (
    <div className={common["page"]}>
      <h1>Health</h1>

      <section className={common["card"]} aria-label="Processes">
        <h2>Processes</h2>
        {status.isPending && <p className={common["muted"]}>Loading…</p>}
        {status.isError && (
          <p role="alert" className={common["error"]}>
            Could not load system status: {errorMessage(status.error)}
          </p>
        )}
        {status.data && (
          <>
            <table className={common["table"]} aria-label="Processes">
              <thead>
                <tr>
                  <th>Process</th>
                  <th>State</th>
                  <th>PID</th>
                  <th>Uptime</th>
                  <th>Restarts (24 h)</th>
                  <th>Last exit</th>
                </tr>
              </thead>
              <tbody>
                {status.data.processes.map((p) => (
                  <ProcessRow key={p.name} process={p} />
                ))}
              </tbody>
            </table>
            <dl className={common["facts"]}>
              <dt>go2rtc</dt>
              <dd>{status.data.go2rtcVersion ?? "unknown"}</dd>
              {Object.entries(status.data.versions).map(([name, version]) => (
                <Fragment key={name}>
                  <dt>{name}</dt>
                  <dd>{version}</dd>
                </Fragment>
              ))}
              <dt>Database</dt>
              <dd>
                {formatBytes(status.data.db.bytes)}, last backup{" "}
                {formatDateTime(status.data.db.lastBackupMs)}
              </dd>
            </dl>
          </>
        )}
      </section>

      <AnalyticsCard cameras={cameras.data} />

      <StatsCard />

      <ModelsCard />

      <section className={common["card"]} aria-label="Stream health">
        <h2>Stream health, last 24 hours</h2>
        <ul className={styles["legend"]}>
          {(Object.keys(STATE_COLORS) as StripState[]).map((s) => (
            <li key={s}>
              <i style={{ background: STATE_COLORS[s] }} /> {s === "none" ? "no data" : s}
            </li>
          ))}
        </ul>
        {cameras.isError && <p className={common["error"]}>{errorMessage(cameras.error)}</p>}
        {cameras.data?.map((c) => (
          <CameraStrips key={c.id} cameraId={c.id} name={c.name} />
        ))}
      </section>

      <section className={common["card"]} aria-label="Notifications">
        <h2>Notifications</h2>
        {notifications.isError && (
          <p className={common["error"]}>{errorMessage(notifications.error)}</p>
        )}
        {notifications.data?.length === 0 && <p className={common["muted"]}>None yet.</p>}
        <ol className={styles["notifications"]}>
          {notifications.data?.map((n) => (
            <li key={n.id}>
              <div>
                <strong>{n.title}</strong>{" "}
                <time className={common["muted"]} dateTime={new Date(n.tsMs).toISOString()}>
                  {formatDateTime(n.tsMs)}
                </time>
              </div>
              <div>{n.body}</div>
              <div className={common["muted"]}>
                {n.sentMs !== null
                  ? "Sent"
                  : n.error
                    ? `Not sent after ${n.attempts} attempts: ${n.error}`
                    : "Pending"}
              </div>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function ProcessRow({ process: p }: { process: ProcessStatus }) {
  const exit =
    p.lastSignal !== undefined
      ? `signal ${p.lastSignal}`
      : p.lastExitCode !== undefined
        ? `code ${p.lastExitCode}`
        : "-";
  return (
    <Fragment>
      <tr>
        <td className={common["rowTitle"]}>{p.name}</td>
        <td data-label="State">
          <span className={styles["state"]} data-tone={PROCESS_TONE[p.state]}>
            {p.state}
          </span>
        </td>
        <td data-label="PID">{p.pid ?? "-"}</td>
        <td data-label="Uptime">{p.uptimeMs === undefined ? "-" : formatDuration(p.uptimeMs)}</td>
        <td data-label="Restarts (24 h)">{p.restarts24h}</td>
        <td data-label="Last exit">{exit}</td>
      </tr>
      {p.recentLog.length > 0 && (
        <tr className={styles["logRow"]}>
          <td colSpan={6} className={common["full"]}>
            <details>
              <summary>Recent output ({p.recentLog.length} lines)</summary>
              <pre className={styles["log"]}>{p.recentLog.join("\n")}</pre>
            </details>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function CameraStrips({ cameraId, name }: { cameraId: string; name: string }) {
  const health = useQuery(streamHealthQuery(cameraId));
  const toMs = health.dataUpdatedAt || Date.now();
  const fromMs = toMs - STRIP_SPAN_MS;
  return (
    <div className={styles["camera"]}>
      <h3>{name}</h3>
      {health.isError && <p className={common["error"]}>{errorMessage(health.error)}</p>}
      {health.data &&
        (["main", "sub"] as const).map((kind) => {
          const runs = healthRuns(health.data, kind, fromMs, toMs);
          const span = toMs - fromMs;
          return (
            <div key={kind} className={styles["strip"]}>
              <span className={styles["kind"]}>{kind}</span>
              <svg
                viewBox="0 0 1000 10"
                preserveAspectRatio="none"
                role="img"
                aria-label={`${name} ${kind} stream health`}
              >
                {runs.map((r) => (
                  <rect
                    key={r.startMs}
                    x={((r.startMs - fromMs) / span) * 1000}
                    width={((r.endMs - r.startMs) / span) * 1000}
                    y={0}
                    height={10}
                    fill={STATE_COLORS[r.state]}
                    data-state={r.state}
                  >
                    <title>{`${r.state === "none" ? "no data" : r.state} ${new Date(r.startMs).toLocaleTimeString()} - ${new Date(r.endMs).toLocaleTimeString()}`}</title>
                  </rect>
                ))}
              </svg>
            </div>
          );
        })}
    </div>
  );
}
