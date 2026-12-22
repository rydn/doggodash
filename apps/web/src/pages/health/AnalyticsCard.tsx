// Analytics card of the health page: the vision daemon's state, execution provider, models and
// outbox, and per camera what the daemon reports (state, frame rates, inference time, today's
// coverage, and the audio listener's level, gate and inference time). Polled every 10 s (the
// daemon's health interval); the SSE analytics.status event invalidates it sooner. On phones the
// per-camera table becomes one card per camera (data-label cells, Storage.module.css).
import {
  type AnalyticsCameraState,
  type AnalyticsCameraStatus,
  type AnalyticsMainHealth,
  type AnalyticsMainState,
  type AnalyticsState,
  type AnalyticsStatus,
  type AudioCameraHealth,
  type AudioModelStatus,
  type AudioState,
  apiRoutes,
  type CameraSummary,
  type EmbedState,
  type EmbedStatus,
} from "@doggodash/shared/api";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { apiRequest, errorMessage } from "../../api/client.js";
import { formatBytes, formatDateTime, formatDuration } from "../storage/format.js";
import common from "../storage/Storage.module.css";
import styles from "./Health.module.css";

export const analyticsKeys = {
  status: () => ["analytics", "status"] as const,
};

export const analyticsStatusQuery = () =>
  queryOptions({
    queryKey: analyticsKeys.status(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.analytics.status, { signal }),
    refetchInterval: 10_000,
  });

type Tone = "ok" | "warn" | "bad" | "muted";

const STATE_TONE: Record<AnalyticsState, Tone> = {
  running: "ok",
  starting: "muted",
  disconnected: "warn",
  degraded: "warn",
  error: "bad",
  disabled: "muted",
};

const STATE_LABEL: Record<AnalyticsState, string> = {
  running: "running",
  starting: "starting",
  disconnected: "disconnected",
  degraded: "degraded",
  error: "error",
  disabled: "turned off",
};

const CAMERA_TONE: Record<AnalyticsCameraState, Tone> = {
  analysing: "ok",
  starting: "muted",
  paused: "muted",
  ptz_moving: "muted",
  stream_error: "warn",
  disabled: "muted",
  error: "bad",
};

const CAMERA_LABEL: Record<AnalyticsCameraState, string> = {
  analysing: "analysing",
  starting: "starting",
  paused: "paused",
  ptz_moving: "PTZ moving",
  stream_error: "stream error",
  disabled: "off",
  error: "error",
};

const MAIN_TONE: Record<AnalyticsMainState, Tone> = {
  analysing: "ok",
  starting: "muted",
  off: "muted",
  gated: "muted",
  stream_error: "warn",
  cpu_ep: "warn",
};

const MAIN_LABEL: Record<AnalyticsMainState, string> = {
  analysing: "analysing",
  starting: "starting",
  off: "off",
  gated: "waiting for recording",
  stream_error: "stream error",
  cpu_ep: "waiting for CoreML or CUDA",
};

const AUDIO_TONE: Record<AudioState, Tone> = {
  listening: "ok",
  starting: "muted",
  off: "muted",
  paused: "muted",
  stream_error: "warn",
  no_model: "warn",
  error: "bad",
};

const AUDIO_LABEL: Record<AudioState, string> = {
  listening: "listening",
  starting: "starting",
  off: "off",
  paused: "paused (talk-back)",
  stream_error: "stream error",
  no_model: "no audio model",
  error: "error",
};

const EMBED_TONE: Record<EmbedState, Tone> = {
  ready: "ok",
  off: "muted",
  no_model: "warn",
  error: "bad",
};

const EMBED_LABEL: Record<EmbedState, string> = {
  ready: "ready",
  off: "off",
  no_model: "no identity model",
  error: "error",
};

/** The embedder's state with its reason, or why there is none. */
export function embedStateText(embed: EmbedStatus | null | undefined): {
  text: string;
  tone: Tone;
} {
  if (!embed) return { text: "no embedder report", tone: "muted" };
  const label = EMBED_LABEL[embed.state];
  return {
    text: embed.reason ? `${label} (${embed.reason})` : label,
    tone: EMBED_TONE[embed.state],
  };
}

/** "dinov2-s:0123456789ab, posture head" or "fake, no posture head"; "-" without a model. */
export function describeEmbedModel(embed: EmbedStatus | null | undefined): string {
  if (!embed?.model) return "-";
  const parts = [embed.model, embed.postureHead ? "posture head" : "no posture head"];
  const ep = describeModelEp(embed.ep);
  if (ep) parts.push(ep);
  if (embed.pose?.model) {
    const poseEp = describeModelEp(embed.pose.ep);
    parts.push(`pose ${embed.pose.model}${poseEp ? ` ${poseEp}` : ""}`);
  }
  return parts.join(", ");
}

/** "p50 21 ms / p95 38 ms, 2 queued, 120 embedded, 0 dropped, 0 crop write errors". */
export function embedCounts(embed: EmbedStatus): string {
  const ms = (v: number | null) => (v === null ? "-" : `${Math.round(v)} ms`);
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    `p50 ${ms(embed.inferP50Ms)} / p95 ${ms(embed.inferP95Ms)}`,
    `${embed.queued} queued`,
    `${embed.embedded} embedded`,
    n(embed.dropped, "job dropped", "jobs dropped"),
    n(embed.cropWriteErrors, "crop write error", "crop write errors"),
  ].join(", ");
}

/** A listening camera quieter than this probably has its microphone off or broken. */
export const MIC_SILENT_DBFS = -80;

/** The audio listener's state, or why there is none. */
export function audioStateText(audio: AudioCameraHealth | null | undefined): {
  text: string;
  tone: Tone;
} {
  if (!audio) return { text: "no audio report", tone: "muted" };
  return { text: AUDIO_LABEL[audio.state], tone: AUDIO_TONE[audio.state] };
}

/** Whether a listening camera hears (almost) nothing at all. */
export function microphoneSilent(audio: AudioCameraHealth | null | undefined): boolean {
  return (
    audio?.state === "listening" && audio.levelDbfs !== null && audio.levelDbfs < MIC_SILENT_DBFS
  );
}

const dbText = (v: number | null) => (v === null ? "-" : `${Math.round(v)}`);

/** "level -42 / floor -61 dBFS, gate open 12%". */
export function audioLevels(audio: AudioCameraHealth): string {
  return `level ${dbText(audio.levelDbfs)} / floor ${dbText(audio.floorDbfs)} dBFS, gate open ${formatCoverage(audio.gateOpenRatio)}`;
}

/** "p95 18 ms, 0 chunks dropped, 1 restart". */
export function audioCounts(audio: AudioCameraHealth): string {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    `p95 ${formatMs(audio.inferMsP95)}`,
    n(audio.chunksDropped, "chunk dropped", "chunks dropped"),
    n(audio.restarts, "restart", "restarts"),
  ].join(", ");
}

/** "yamnet (sha256 0123456789ab…), bark head v2" or "…, no bark head". */
export function describeAudioModel(model: AudioModelStatus | null): string {
  if (!model) return "-";
  const head = model.headVersion === null ? "no bark head" : `bark head v${model.headVersion}`;
  const ep = describeModelEp(model.ep);
  return `${model.name} (sha256 ${model.sha256.slice(0, 12)}…), ${head}${ep ? `, ${ep}` : ""}`;
}

const EP_LABEL: Record<NonNullable<AudioModelStatus["ep"]>["active"], string> = {
  coreml: "CoreML",
  cuda: "CUDA",
  cpu: "CPU",
  none: "no model",
};

/**
 * "on CUDA", "on CPU", "on CPU (CUDA failed: …)" for a model loaded once (audio tagger,
 * embedder, pose model); "" when the server does not report it.
 */
export function describeModelEp(ep: AudioModelStatus["ep"]): string {
  if (!ep) return "";
  const on = `on ${EP_LABEL[ep.active]}`;
  return ep.error ? `${on} (${ep.error})` : on;
}

/**
 * The main stream (small-dog) pass state with its reason, or why there is none. Waiting for a
 * CoreML or CUDA session that will never come (CPU only: both "off") is not a warning.
 */
export function mainStateText(
  main: AnalyticsMainHealth | null | undefined,
  ep?: AnalyticsStatus["ep"],
): {
  text: string;
  tone: Tone;
} {
  if (!main) return { text: "not reported", tone: "muted" };
  if (main.state === "cpu_ep" && ep?.active === "cpu") {
    if (ep.cuda === "building") return { text: "waiting for CUDA", tone: "warn" };
    if (ep.coreml === "compiling") return { text: "waiting for CoreML", tone: "warn" };
    if (ep.cuda === "failed") return { text: "off (CUDA failed)", tone: "warn" };
    if (ep.coreml === "failed") return { text: "off (CoreML failed)", tone: "warn" };
    if (ep.coreml === "off" && ep.cuda === "off") {
      return { text: "off (needs CoreML or CUDA)", tone: "muted" };
    }
  }
  const label = MAIN_LABEL[main.state];
  return { text: main.reason ? `${label} (${main.reason})` : label, tone: MAIN_TONE[main.state] };
}

/** "1.0 tiles/s, 4.8 crops/s, 5.8 inferences/s". */
export function mainRates(main: AnalyticsMainHealth): string {
  return `${main.tilePassesPerS.toFixed(1)} tiles/s, ${main.cropsPerS.toFixed(1)} crops/s, ${main.inferPerS.toFixed(1)} inferences/s`;
}

/** "2 tile passes skipped, 0 stale frames, 1 static object ignored". */
export function mainCounts(main: AnalyticsMainHealth): string {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    n(main.tilePassesSkipped, "tile pass skipped", "tile passes skipped"),
    n(main.staleFrames, "stale frame", "stale frames"),
    n(main.staticMasked, "static object ignored", "static objects ignored"),
  ].join(", ");
}

/** "CoreML", "CUDA", "CPU (CoreML compiling)", "CPU (CUDA failed: …)". */
export function describeEp(ep: AnalyticsStatus["ep"]): string {
  if (!ep) return "-";
  if (ep.active === "coreml") return "CoreML";
  if (ep.active === "cuda") return "CUDA";
  if (ep.active === "none") return ep.error ? `none (${ep.error})` : "none";
  switch (ep.cuda) {
    case "building":
      return "CPU (CUDA starting)";
    case "failed":
      return ep.error ? `CPU (CUDA failed: ${ep.error})` : "CPU (CUDA failed)";
    case "ready":
      return "CPU (CUDA ready)";
    case "off":
      break;
  }
  switch (ep.coreml) {
    case "compiling":
      return "CPU (CoreML compiling)";
    case "failed":
      return ep.error ? `CPU (CoreML failed: ${ep.error})` : "CPU (CoreML failed)";
    case "ready":
      return "CPU (CoreML ready)";
    case "off":
      return "CPU";
  }
}

/** The camera's state with its reason, or why there is none. */
export function cameraStateText(c: AnalyticsCameraStatus): { text: string; tone: Tone } {
  if (!c.enabled) return { text: "detection off", tone: "muted" };
  if (c.state === null) return { text: "not reported yet", tone: "muted" };
  const label = CAMERA_LABEL[c.state];
  return { text: c.reason ? `${label} (${c.reason})` : label, tone: CAMERA_TONE[c.state] };
}

export function formatCoverage(fraction: number | null): string {
  return fraction === null ? "-" : `${Math.round(fraction * 100)}%`;
}

function formatMs(ms: number | null): string {
  return ms === null ? "-" : `${Math.round(ms)} ms`;
}

function formatAge(ms: number | null, nowMs: number): string {
  return ms === null ? "-" : `${formatDuration(Math.max(0, nowMs - ms))} ago`;
}

export function AnalyticsCard({ cameras }: { cameras: readonly CameraSummary[] | undefined }) {
  const status = useQuery(analyticsStatusQuery());
  return (
    <section className={common["card"]} aria-label="Analytics">
      <h2>Analytics</h2>
      {status.isPending && <p className={common["muted"]}>Loading…</p>}
      {status.isError && (
        <p role="alert" className={common["error"]}>
          Could not load analytics status: {errorMessage(status.error)}
        </p>
      )}
      {status.data && (
        <AnalyticsDetails
          status={status.data}
          cameras={cameras}
          nowMs={status.dataUpdatedAt || Date.now()}
        />
      )}
    </section>
  );
}

function AnalyticsDetails({
  status: s,
  cameras,
  nowMs,
}: {
  status: AnalyticsStatus;
  cameras: readonly CameraSummary[] | undefined;
  nowMs: number;
}) {
  const nameOf = (id: string) => cameras?.find((c) => c.id === id)?.name ?? id;
  return (
    <>
      <p>
        <span className={styles["state"]} data-tone={STATE_TONE[s.state]}>
          {STATE_LABEL[s.state]}
        </span>{" "}
        <span className={common["muted"]}>since {formatDateTime(s.sinceMs)}</span>
      </p>
      {s.detail && <p className={common["muted"]}>{s.detail}</p>}
      <dl className={common["facts"]}>
        <dt>Daemon</dt>
        <dd>
          {s.daemon
            ? `${s.daemon.version}, protocol ${s.daemon.protocolVersion}, connected ${formatDateTime(s.daemon.connectedSinceMs)}`
            : "not connected"}
        </dd>
        <dt>Inference</dt>
        <dd>{describeEp(s.ep)}</dd>
        <dt>Model</dt>
        <dd>
          {s.model
            ? `${s.model.name} (${s.model.inputSize} px, sha256 ${s.model.sha256.slice(0, 12)}…)`
            : "-"}
        </dd>
        <dt>Audio model</dt>
        <dd>{describeAudioModel(s.audioModel)}</dd>
        <dt>Identity embedder</dt>
        <dd>
          <span className={styles["state"]} data-tone={embedStateText(s.embed).tone}>
            {embedStateText(s.embed).text}
          </span>
          {s.embed && (
            <>
              <div className={common["muted"]}>{describeEmbedModel(s.embed)}</div>
              <div className={common["muted"]}>{embedCounts(s.embed)}</div>
            </>
          )}
        </dd>
        <dt>Memory (RSS)</dt>
        <dd>{formatBytes(s.rssBytes)}</dd>
        <dt>Outbox</dt>
        <dd>
          {s.spool
            ? `${formatBytes(s.spool.bytes)}, oldest ${formatDateTime(s.spool.oldestMs)}, ${s.spool.droppedUpdates} position updates dropped`
            : "-"}
        </dd>
        <dt>Last report</dt>
        <dd>{formatAge(s.lastHealthMs, nowMs)}</dd>
      </dl>

      {s.cameras.length > 0 && (
        <div className={styles["scroll"]}>
          <table className={common["table"]} aria-label="Analytics per camera">
            <thead>
              <tr>
                <th>Camera</th>
                <th>State</th>
                <th>Frames in / analysed</th>
                <th>Dropped / decoder restarts</th>
                <th>Inference p50 / p95</th>
                <th>Last frame</th>
                <th>Analysed today</th>
                <th>Small-dog pass (main stream)</th>
                <th>Audio</th>
              </tr>
            </thead>
            <tbody>
              {s.cameras.map((c) => {
                const state = cameraStateText(c);
                const h = c.health;
                return (
                  <tr key={c.cameraId}>
                    <td className={common["rowTitle"]}>{nameOf(c.cameraId)}</td>
                    <td data-label="State">
                      <span className={styles["state"]} data-tone={state.tone}>
                        {state.text}
                      </span>
                      {c.sinceMs !== null && (
                        <div className={common["muted"]}>{formatAge(c.sinceMs, nowMs)}</div>
                      )}
                    </td>
                    <td data-label="Frames in / analysed">
                      {h ? `${h.fpsIn.toFixed(1)} / ${h.fpsInferred.toFixed(1)} fps` : "-"}
                    </td>
                    <td data-label="Dropped / decoder restarts">
                      {h ? `${h.framesDropped} / ${h.decodeRestarts}` : "-"}
                    </td>
                    <td data-label="Inference p50 / p95">
                      {h ? `${formatMs(h.inferMsP50)} / ${formatMs(h.inferMsP95)}` : "-"}
                    </td>
                    <td data-label="Last frame">{formatAge(h?.lastFrameMs ?? null, nowMs)}</td>
                    <td data-label="Analysed today">{formatCoverage(c.coverageToday)}</td>
                    <td data-label="Small-dog pass">
                      <MainCell main={h?.main} ep={s.ep} />
                    </td>
                    <td data-label="Audio">
                      <AudioCell audio={c.audio} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function MainCell({
  main,
  ep,
}: {
  main: AnalyticsMainHealth | null | undefined;
  ep: AnalyticsStatus["ep"];
}) {
  const state = mainStateText(main, ep);
  return (
    <>
      <span className={styles["state"]} data-tone={state.tone}>
        {state.text}
      </span>
      {main && main.state !== "off" && main.state !== "gated" && (
        <>
          <div className={common["muted"]}>{mainRates(main)}</div>
          <div className={common["muted"]}>{mainCounts(main)}</div>
        </>
      )}
    </>
  );
}

function AudioCell({ audio }: { audio: AudioCameraHealth | null }) {
  const state = audioStateText(audio);
  return (
    <>
      <span className={styles["state"]} data-tone={state.tone}>
        {state.text}
      </span>
      {microphoneSilent(audio) && (
        <div>
          <span className={styles["state"]} data-tone="warn">
            Microphone silent?
          </span>
        </div>
      )}
      {audio && audio.state !== "off" && (
        <>
          <div className={common["muted"]}>{audioLevels(audio)}</div>
          <div className={common["muted"]}>{audioCounts(audio)}</div>
        </>
      )}
    </>
  );
}
