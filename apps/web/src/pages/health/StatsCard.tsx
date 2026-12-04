// Statistics card of the health page: status of the nightly statistics rebuild,
// minute queue, data quality issues, and a rebuild trigger. Polled regularly;
// the SSE stats.updated event invalidates it sooner.
import { apiRoutes, type StatsStatus } from "@doggodash/shared/api";
import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { formatDateTime, formatDuration } from "../storage/format.js";
import common from "../storage/Storage.module.css";
import styles from "./Health.module.css";

export const statsKeys = {
  status: () => ["stats", "status"] as const,
};

export const statsStatusQuery = () =>
  queryOptions({
    queryKey: statsKeys.status(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.status, { signal }),
    refetchInterval: 10_000,
  });

type Tone = "ok" | "warn" | "bad" | "muted";

function statusTone(status: StatsStatus): Tone {
  if (status.lastError !== null) return "bad";
  if (status.dirtyDays > 0) return "warn";
  return "ok";
}

export function StatsCard() {
  const status = useQuery(statsStatusQuery());
  return (
    <section className={common["card"]} aria-label="Statistics">
      <h2>Statistics</h2>
      {status.isPending && <p className={common["muted"]}>Loading…</p>}
      {status.isError && (
        <p role="alert" className={common["error"]}>
          Could not load statistics status: {errorMessage(status.error)}
        </p>
      )}
      {status.data && <StatsDetails status={status.data} />}
    </section>
  );
}

function StatsDetails({ status }: { status: StatsStatus }) {
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const tone = statusTone(status);

  const rebuild = useMutation({
    mutationFn: () => {
      const today = new Date().toISOString().split("T")[0] ?? "";
      const from30 =
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split("T")[0] ?? "";
      return apiRequest(apiRoutes.stats.rebuild, {
        body: { from: from30, to: today },
      });
    },
    onSuccess: () => {
      setConfirmRebuild(false);
    },
  });

  return (
    <>
      <p>
        <span className={styles["state"]} data-tone={tone}>
          {status.lastError
            ? "error"
            : status.dirtyDays > 0
              ? `${status.dirtyDays} day${status.dirtyDays === 1 ? "" : "s"} to rebuild`
              : "current"}
        </span>
      </p>
      {status.lastError && <p className={common["muted"]}>Last error: {status.lastError}</p>}
      <dl className={common["facts"]}>
        <dt>Last nightly rebuild</dt>
        <dd>
          {status.lastNightlyMs !== null
            ? `${formatDateTime(status.lastNightlyMs)} (${formatDuration(status.lastNightlyDurationMs ?? 0)})`
            : "not yet"}
        </dd>
        {status.oldestDirtyDay !== null && (
          <>
            <dt>Oldest dirty day</dt>
            <dd>{status.oldestDirtyDay}</dd>
          </>
        )}
        <dt>Minute pass lag</dt>
        <dd>{status.lagMs !== null ? formatDuration(status.lagMs) : "not yet"} ago</dd>
        <dt>Queued for analysis</dt>
        <dd>
          {status.queueMinutes} minute{status.queueMinutes === 1 ? "" : "s"}
        </dd>
        <dt>Alerts sent in 24 h</dt>
        <dd>{status.alertsSent24h}</dd>
        <dt>Timezone</dt>
        <dd>{status.timezone}</dd>
      </dl>

      <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "12px" }}>
        {!confirmRebuild ? (
          <button
            type="button"
            onClick={() => setConfirmRebuild(true)}
            disabled={rebuild.isPending}
          >
            Rebuild statistics (last 30 days)
          </button>
        ) : (
          <>
            <span className={common["muted"]}>
              This rebuilds rollups for the past 30 days. Continue?
            </span>
            <button
              type="button"
              className="primary"
              onClick={() => rebuild.mutate()}
              disabled={rebuild.isPending}
            >
              Rebuild now
            </button>
            <button
              type="button"
              onClick={() => setConfirmRebuild(false)}
              disabled={rebuild.isPending}
            >
              Cancel
            </button>
          </>
        )}
      </div>

      {rebuild.isError && (
        <p role="alert" className={common["error"]}>
          Rebuild failed: {errorMessage(rebuild.error)}
        </p>
      )}
      {rebuild.isSuccess && <p className={common["muted"]}>Rebuild initiated.</p>}
    </>
  );
}
