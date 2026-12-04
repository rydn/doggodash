import {
  type AnalyticsSettings,
  apiRoutes,
  type CameraDetection,
  type CameraDetectionPatch,
  CROP_FPS,
  type DetectionClass,
  type DetectionOverrides,
  detectionOverridesSchema,
  type PoseLogEntry,
  type Preset,
  TILE_FPS,
} from "@doggodash/shared/api";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { cameraQuery, poseLogQuery, ptzStateQuery } from "../../api/queries.js";
import { LivePlayer } from "../../components/live/LivePlayer.js";
import { TalkButton } from "../../components/live/TalkButton.js";
import { PtzPanel } from "../../components/ptz/PtzPanel.js";
import { StatusBadge } from "../../components/StatusBadge.js";
import { ClassChecks, fromPercent, toPercent } from "../settings/AnalyticsFields.js";
import { settingsQuery } from "../settings/index.js";
import styles from "./Camera.module.css";
import { ZoneEditor } from "./ZoneEditor.js";

type Tab = "live" | "analytics";

/**
 * One camera: main stream with audio, PTZ, presets, push-to-talk and the recent pose log; the
 * Analytics tab holds the zone editor and the camera's detection settings.
 */
export function CameraPage({ cameraId }: { cameraId: string }) {
  const camera = useQuery(cameraQuery(cameraId));
  const [muted, setMuted] = useState(true);
  const [tab, setTab] = useState<Tab>("live");
  const tabsId = useId();

  if (camera.isPending) return <p className={styles["message"]}>Loading camera…</p>;
  if (camera.isError) {
    return (
      <p className={styles["message"]} role="alert">
        Could not load camera: {errorMessage(camera.error)}
      </p>
    );
  }
  const cam = camera.data;

  return (
    <div className={styles["layout"]}>
      <section className={styles["video"]}>
        <header className={styles["header"]}>
          <h1>{cam.name}</h1>
          <StatusBadge camera={cam} />
          <span className={styles["spacer"]} />
          <Link to="/timeline/$cameraId" params={{ cameraId }}>
            Recordings
          </Link>
        </header>
        {cam.enabled ? (
          <>
            <div className={styles["tabs"]} role="tablist" aria-label="Camera views">
              {(["live", "analytics"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  id={`${tabsId}-${t}`}
                  aria-selected={tab === t}
                  aria-controls={`${tabsId}-${t}-panel`}
                  onClick={() => setTab(t)}
                >
                  {t === "live" ? "Live" : "Analytics"}
                </button>
              ))}
            </div>
            <div
              role="tabpanel"
              id={`${tabsId}-${tab}-panel`}
              aria-labelledby={`${tabsId}-${tab}`}
              className={styles["panel"]}
            >
              {tab === "live" ? (
                <>
                  <LivePlayer cameraId={cameraId} kind="main" muted={muted} />
                  <div className={styles["videoBar"]}>
                    <button type="button" onClick={() => setMuted((m) => !m)} aria-pressed={!muted}>
                      {muted ? "Unmute" : "Mute"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <section aria-label="Zones">
                    <h2 className={styles["sectionTitle"]}>Zones</h2>
                    <ZoneEditor camera={cam} />
                  </section>
                  <DetectionForm cameraId={cameraId} />
                </>
              )}
            </div>
          </>
        ) : (
          <p className={styles["message"]}>This camera is disabled.</p>
        )}
      </section>
      <aside className={styles["side"]}>
        {cam.enabled && cam.ptz.available && <PtzPanel cameraId={cameraId} />}
        {cam.enabled && (
          <section aria-label="Push to talk">
            <h3>Talk</h3>
            <TalkButton cameraId={cameraId} configured={cam.talkback.available} />
          </section>
        )}
        {cam.ptz.available && <PoseLog cameraId={cameraId} />}
      </aside>
    </div>
  );
}

const EVENT_LABELS: Record<PoseLogEntry["event"], string> = {
  startup: "Startup",
  move_start: "Move started",
  move_end: "Move ended",
  goto_preset: "Go to preset",
  external_move: "Moved outside DoggoDash",
};

export function describePose(entry: PoseLogEntry, presets: readonly Preset[]): string {
  const parts = [EVENT_LABELS[entry.event]];
  const preset = entry.presetId === null ? undefined : presets.find((p) => p.id === entry.presetId);
  if (preset) parts.push(`at "${preset.name}"`);
  else if (entry.position) {
    parts.push(`pan ${entry.position.pan.toFixed(2)} tilt ${entry.position.tilt.toFixed(2)}`);
  }
  return parts.join(" ");
}

function PoseLog({ cameraId }: { cameraId: string }) {
  const log = useQuery(poseLogQuery(cameraId));
  const ptz = useQuery(ptzStateQuery(cameraId));
  const presets = ptz.data?.presets ?? [];
  return (
    <section aria-label="Recent movements">
      <h3>Recent movements</h3>
      {log.isError && <p className={styles["message"]}>{errorMessage(log.error)}</p>}
      {log.data?.length === 0 && <p className={styles["message"]}>Nothing yet.</p>}
      <ol className={styles["poseLog"]}>
        {log.data?.map((entry) => (
          <li key={entry.id}>
            <time dateTime={new Date(entry.tsMs).toISOString()}>
              {new Date(entry.tsMs).toLocaleString()}
            </time>
            <span>{describePose(entry, presets)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

// ---- per-camera detection settings ---------------------------------------------------------

export const detectionKeys = {
  camera: (cameraId: string) => ["analytics", "detection", cameraId] as const,
};

export const detectionQuery = (cameraId: string) =>
  queryOptions({
    queryKey: detectionKeys.camera(cameraId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.analytics.detection, { params: { cameraId }, signal }),
  });

const OVERRIDE_NUMBERS = ["minScore", "threshold", "minArea", "maxArea"] as const;
type OverrideNumber = (typeof OVERRIDE_NUMBERS)[number];
const isArea = (key: OverrideNumber) => key === "minArea" || key === "maxArea";

const OVERRIDE_LABELS: Record<OverrideNumber, string> = {
  minScore: "Score to start a track (0-1)",
  threshold: "Score to confirm a track (0-1)",
  minArea: "Smallest box (% of frame)",
  maxArea: "Largest box (% of frame)",
};

const RATE_KEYS = ["tileFps", "cropFps"] as const;
type RateKey = (typeof RATE_KEYS)[number];

/** The main stream (small-dog) pass rates a camera can pick; the server config is the default. */
const RATE_CHOICES: Record<RateKey, readonly number[]> = { tileFps: TILE_FPS, cropFps: CROP_FPS };

const RATE_LABELS: Record<RateKey, string> = {
  tileFps: "Small-dog search (main stream tiles per second)",
  cropFps: "Small-dog follow (main stream crops per second)",
};

const rateText = (key: RateKey, fps: number) =>
  key === "tileFps" && fps === 0 ? "Off" : `${fps} per second`;

/**
 * Form state: numbers as typed (empty = use the global setting), areas in percent; rates as the
 * selected option ("" = use the server config's rate).
 */
export interface DetectionDraft {
  enabled: boolean;
  classes: DetectionClass[] | null;
  numbers: Record<OverrideNumber, string>;
  rates: Record<RateKey, string>;
}

export function detectionDraft(d: CameraDetection): DetectionDraft {
  const shown = (key: OverrideNumber) => {
    const v = d.overrides[key];
    if (v === undefined) return "";
    return String(isArea(key) ? toPercent(v) : v);
  };
  return {
    enabled: d.enabled,
    classes: d.overrides.classes ? [...d.overrides.classes] : null,
    numbers: {
      minScore: shown("minScore"),
      threshold: shown("threshold"),
      minArea: shown("minArea"),
      maxArea: shown("maxArea"),
    },
    rates: {
      tileFps: d.overrides.tileFps === undefined ? "" : String(d.overrides.tileFps),
      cropFps: d.overrides.cropFps === undefined ? "" : String(d.overrides.cropFps),
    },
  };
}

/** The overrides the draft describes (not validated). */
export function draftOverrides(draft: DetectionDraft): DetectionOverrides {
  const overrides: DetectionOverrides = {};
  if (draft.classes !== null) overrides.classes = draft.classes;
  for (const key of OVERRIDE_NUMBERS) {
    const text = draft.numbers[key].trim();
    if (text === "") continue;
    const n = Number(text);
    overrides[key] = isArea(key) && Number.isFinite(n) ? fromPercent(n) : n;
  }
  for (const key of RATE_KEYS) {
    if (draft.rates[key] !== "") overrides[key] = Number(draft.rates[key]);
  }
  return overrides;
}

const canonical = (o: DetectionOverrides) =>
  JSON.stringify([
    o.classes ?? null,
    ...OVERRIDE_NUMBERS.map((k) => o[k] ?? null),
    ...RATE_KEYS.map((k) => o[k] ?? null),
  ]);

/** What to PATCH (overrides replace the whole object), or null when nothing changed. */
export function detectionPatch(
  current: CameraDetection,
  draft: DetectionDraft,
): CameraDetectionPatch | null {
  const patch: CameraDetectionPatch = {};
  if (draft.enabled !== current.enabled) patch.enabled = draft.enabled;
  const overrides = draftOverrides(draft);
  if (canonical(overrides) !== canonical(current.overrides)) patch.overrides = overrides;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the draft cannot be saved, or null. */
export function detectionProblem(draft: DetectionDraft): string | null {
  if (draft.classes?.length === 0) return "Pick at least one class, or use the global classes.";
  const overrides = draftOverrides(draft);
  if (!detectionOverridesSchema.safeParse(overrides).success) {
    return "Overrides must be numbers in range (scores 0-1, boxes 0-100 %).";
  }
  return null;
}

function DetectionForm({ cameraId }: { cameraId: string }) {
  const detection = useQuery(detectionQuery(cameraId));
  const settings = useQuery(settingsQuery());
  return (
    <section aria-label="Detection" className={styles["detection"]}>
      <h2 className={styles["sectionTitle"]}>Detection</h2>
      {detection.isPending && <p className={styles["message"]}>Loading…</p>}
      {detection.isError && (
        <p role="alert" className={styles["problem"]}>
          Could not load detection settings: {errorMessage(detection.error)}
        </p>
      )}
      {detection.data && (
        <DetectionFields current={detection.data} global={settings.data?.analytics} />
      )}
    </section>
  );
}

function DetectionFields({
  current,
  global,
}: {
  current: CameraDetection;
  global: AnalyticsSettings | undefined;
}) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(() => detectionDraft(current));
  useEffect(() => setDraft(detectionDraft(current)), [current]);
  const patch = detectionPatch(current, draft);
  const problem = detectionProblem(draft);

  const save = useMutation({
    mutationFn: (body: CameraDetectionPatch) =>
      apiRequest(apiRoutes.analytics.patchDetection, {
        params: { cameraId: current.cameraId },
        body,
      }),
    onSuccess: (saved) => client.setQueryData(detectionKeys.camera(current.cameraId), saved),
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (patch && !problem) save.mutate(patch);
  };
  const globalValue = (key: OverrideNumber) => {
    if (!global) return undefined;
    return `global ${isArea(key) ? toPercent(global[key]) : global[key]}`;
  };

  return (
    <form onSubmit={onSubmit} aria-label="Detection settings" className={styles["zoneForm"]}>
      <label className={styles["check"]}>
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => {
            const enabled = e.target.checked;
            setDraft((d) => ({ ...d, enabled }));
          }}
        />{" "}
        Detect animals and people on this camera
      </label>
      <label className={styles["check"]}>
        <input
          type="checkbox"
          checked={draft.classes !== null}
          onChange={(e) => {
            const own = e.target.checked;
            setDraft((d) => ({ ...d, classes: own ? [...(global?.classes ?? ["dog"])] : null }));
          }}
        />{" "}
        Detect other classes than the global setting
      </label>
      {draft.classes !== null && (
        <ClassChecks
          legend="Detect on this camera"
          value={draft.classes}
          onChange={(classes) => setDraft((d) => ({ ...d, classes }))}
        />
      )}
      <div className={styles["zoneFields"]}>
        {OVERRIDE_NUMBERS.map((key) => (
          <label key={key}>
            {OVERRIDE_LABELS[key]}
            <input
              type="number"
              min={0}
              max={isArea(key) ? 100 : 1}
              step="any"
              placeholder={globalValue(key)}
              value={draft.numbers[key]}
              onChange={(e) => {
                const text = e.target.value;
                setDraft((d) => ({ ...d, numbers: { ...d.numbers, [key]: text } }));
              }}
            />
          </label>
        ))}
      </div>
      <p className={styles["meta"]}>Leave a value empty to use the global setting.</p>
      <div className={styles["zoneFields"]}>
        {RATE_KEYS.map((key) => (
          <label key={key}>
            {RATE_LABELS[key]}
            <select
              value={draft.rates[key]}
              onChange={(e) => {
                const text = e.target.value;
                setDraft((d) => ({ ...d, rates: { ...d.rates, [key]: text } }));
              }}
            >
              <option value="">Server setting</option>
              {RATE_CHOICES[key].map((fps) => (
                <option key={fps} value={String(fps)}>
                  {rateText(key, fps)}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <p className={styles["meta"]}>
        The small-dog pass looks for dogs too small for the normal detector in the camera&apos;s
        full-resolution stream. Off saves the most power; follow only runs while it tracks a small
        dog.
      </p>
      {problem && <p className={styles["problem"]}>{problem}</p>}
      <div className={styles["toolbar"]}>
        <button type="submit" className="primary" disabled={!patch || !!problem || save.isPending}>
          Save detection
        </button>
        <button type="button" disabled={!patch} onClick={() => setDraft(detectionDraft(current))}>
          Reset
        </button>
        {save.isSuccess && !patch && <span className={styles["meta"]}>Saved.</span>}
      </div>
      {save.isError && (
        <p role="alert" className={styles["problem"]}>
          Could not save: {errorMessage(save.error)}
        </p>
      )}
    </form>
  );
}
