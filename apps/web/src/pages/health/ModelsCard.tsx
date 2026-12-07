// Behaviour and captions card of the health page (phase 6): one row for the behaviour model
// (state, windows scored per minute, backlog, model sha and training date) and one for auto
// captions (provider, state, queue, done/failed/skipped in 24 h, median latency, memory, Gemini
// calls against the daily cap). Both poll.
import type { BehaviourStatus, VlmState, VlmStatus } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { errorMessage } from "../../api/client.js";
import { captionSourceLabel, PROVIDER_LABELS } from "../../components/captions/caption-math.js";
import { vlmStatusQuery } from "../../components/captions/queries.js";
import { BEHAVIOUR_STATE_TEXT } from "../behaviour/BehaviourHub.js";
import { behaviourStatusQuery } from "../behaviour/queries.js";
import { formatBytes, formatDateTime } from "../storage/format.js";
import common from "../storage/Storage.module.css";
import styles from "./Health.module.css";

type Tone = "ok" | "warn" | "bad" | "muted";

export const VLM_STATE_TEXT: Readonly<Record<VlmState, string>> = {
  off: "off",
  no_model: "no model",
  idle: "idle (starts on demand)",
  starting: "starting",
  ready: "ready",
  backoff: "restarting",
  failed: "failed",
  no_key: "no API key",
  auth_failed: "key refused",
  daily_cap: "daily limit reached",
  cloud_disabled: "cloud disabled on this host",
};

const VLM_TONE: Readonly<Record<VlmState, Tone>> = {
  off: "muted",
  no_model: "warn",
  idle: "ok",
  starting: "muted",
  ready: "ok",
  backoff: "warn",
  failed: "bad",
  no_key: "warn",
  auth_failed: "bad",
  daily_cap: "warn",
  cloud_disabled: "muted",
};

const BEHAVIOUR_TONE: Readonly<Record<BehaviourStatus["state"], Tone>> = {
  off: "muted",
  no_head: "warn",
  wrong_models: "bad",
  ready: "ok",
};

/** One line of numbers of the behaviour row. */
export function behaviourSummary(s: BehaviourStatus): string {
  const parts = [
    `${s.windowsPerMin.toFixed(1)} windows/min`,
    `${s.backlog} waiting`,
    `${s.samples24h} samples in 24 h`,
  ];
  if (s.head) {
    parts.push(
      `model ${s.head.sha256.slice(0, 8)}${s.head.trainedOn ? ` trained ${s.head.trainedOn}` : ""}`,
    );
  }
  return parts.join(", ");
}

/** One line of numbers of the VLM row. */
export function vlmSummary(s: VlmStatus): string {
  const parts = [
    `${s.queued} queued`,
    `${s.done24h} done, ${s.failed24h} failed, ${s.skipped24h} skipped in 24 h`,
  ];
  if (s.latencyP50Ms !== null) parts.push(`median ${(s.latencyP50Ms / 1000).toFixed(1)} s`);
  if (s.rssBytes !== null) parts.push(`${formatBytes(s.rssBytes)} memory`);
  if (s.provider !== "off" && s.model) {
    parts.push(captionSourceLabel({ provider: s.provider, model: s.model.name }));
  }
  if (s.provider === "gemini") {
    parts.push(`${s.gemini.calls24h} of ${s.gemini.cap} Gemini calls in 24 h`);
  }
  return parts.join(", ");
}

/** "Auto captions · Gemini": the row title names the active provider. */
export function vlmRowTitle(s: VlmStatus | undefined): string {
  if (!s) return "Auto captions";
  return `Auto captions · ${s.provider === "off" ? "off" : PROVIDER_LABELS[s.provider]}`;
}

export function ModelsCard() {
  const behaviour = useQuery(behaviourStatusQuery());
  const vlm = useQuery(vlmStatusQuery());
  return (
    <section className={common["card"]} aria-label="Behaviour and captions">
      <h2>Behaviour and captions</h2>
      <table className={common["table"]} aria-label="Behaviour and captions">
        <thead>
          <tr>
            <th>Part</th>
            <th>State</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className={common["rowTitle"]}>
              <Link to="/behaviour">Behaviour model</Link>
            </td>
            {behaviour.isError ? (
              <td colSpan={2} data-label="State" className={common["error"]}>
                {errorMessage(behaviour.error)}
              </td>
            ) : behaviour.data ? (
              <>
                <td data-label="State">
                  <span
                    className={styles["state"]}
                    data-tone={BEHAVIOUR_TONE[behaviour.data.state]}
                  >
                    {BEHAVIOUR_STATE_TEXT[behaviour.data.state].toLowerCase()}
                  </span>
                  {behaviour.data.reason && (
                    <div className={common["muted"]}>{behaviour.data.reason}</div>
                  )}
                </td>
                <td data-label="Details">{behaviourSummary(behaviour.data)}</td>
              </>
            ) : (
              <td colSpan={2} data-label="State" className={common["muted"]}>
                Loading…
              </td>
            )}
          </tr>
          <tr>
            <td className={common["rowTitle"]}>{vlmRowTitle(vlm.data)}</td>
            {vlm.isError ? (
              <td colSpan={2} data-label="State" className={common["error"]}>
                {errorMessage(vlm.error)}
              </td>
            ) : vlm.data ? (
              <>
                <td data-label="State">
                  <span className={styles["state"]} data-tone={VLM_TONE[vlm.data.state]}>
                    {VLM_STATE_TEXT[vlm.data.state]}
                  </span>
                  {vlm.data.reason && <div className={common["muted"]}>{vlm.data.reason}</div>}
                </td>
                <td data-label="Details">
                  {vlmSummary(vlm.data)}
                  {vlm.data.lastJobMs !== null && (
                    <div className={common["muted"]}>
                      Last caption job {formatDateTime(vlm.data.lastJobMs)}
                    </div>
                  )}
                </td>
              </>
            ) : (
              <td colSpan={2} data-label="State" className={common["muted"]}>
                Loading…
              </td>
            )}
          </tr>
        </tbody>
      </table>
    </section>
  );
}
