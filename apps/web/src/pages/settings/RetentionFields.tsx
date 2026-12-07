// Footage retention section of the settings form (docs/phase6-design.md section 1): a default
// profile for every camera plus optional per-camera profiles. A profile keeps everything for
// continuousDays and the footage matching its mode (everything, motion, active objects) for
// modeDays. Saved through PATCH /api/storage/retention, separately from PATCH /api/settings.
// While nothing was saved (custom false) the draft is null and the defaults follow
// "Keep footage for", which is today's behaviour.
import {
  apiRoutes,
  checkRetentionSettings,
  defaultRetentionSettings,
  RETENTION_MAX_DAYS,
  type RetentionMode,
  type RetentionProfile,
  type RetentionSettings,
  type RetentionSettingsPatch,
  retentionSettingsSchema,
} from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { SegmentedControl } from "../../components/ui/index.js";
import common from "../storage/Storage.module.css";
import { ClassChecks } from "./AnalyticsFields.js";
import styles from "./Settings.module.css";

export const retentionQuery = () =>
  queryOptions({
    queryKey: [...queryKeys.storage.all(), "retention"] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.storage.retention, { signal }),
  });

/** null: nothing saved, the defaults follow retentionDays. */
export type RetentionDraft = RetentionSettings | null;

export const MODE_LABELS: Record<RetentionMode, string> = {
  all: "Everything",
  motion: "Motion",
  active_objects: "Active objects",
};

/** What the mode keeps for modeDays, in plain words. */
const MODE_KEEPS: Record<RetentionMode, string> = {
  all: "all footage",
  motion: "footage with movement",
  active_objects: "footage with a moving person or animal",
};

/** The settings in effect for a draft. */
export function effectiveRetention(
  draft: RetentionDraft,
  retentionDays: number,
): RetentionSettings {
  return draft ?? defaultRetentionSettings(retentionDays);
}

function sameProfile(a: RetentionProfile | undefined, b: RetentionProfile | undefined): boolean {
  if (!a || !b) return a === b;
  return a.mode === b.mode && a.continuousDays === b.continuousDays && a.modeDays === b.modeDays;
}

function sameClasses(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((c, i) => b[i] === c);
}

/** True when the settings keep everything retentionDays on every camera (pre-phase-6). */
export function isTodaysBehaviour(settings: RetentionSettings, retentionDays: number): boolean {
  const d = defaultRetentionSettings(retentionDays);
  return (
    sameProfile(settings.default, d.default) &&
    Object.keys(settings.cameras).length === 0 &&
    sameClasses([...settings.activeClasses].sort(), [...d.activeClasses].sort())
  );
}

/**
 * The PATCH /api/storage/retention body turning `current` into `next`, or null when nothing
 * changed. `retentionDays` is the value the defaults follow (the draft's, as it is saved first).
 */
export function retentionPatch(
  current: RetentionDraft,
  next: RetentionDraft,
  retentionDays: number,
): RetentionSettingsPatch | null {
  if (next === null) return null;
  const from = effectiveRetention(current, retentionDays);
  const patch: RetentionSettingsPatch = {};
  if (!sameProfile(from.default, next.default)) patch.default = next.default;
  const cameras: NonNullable<RetentionSettingsPatch["cameras"]> = {};
  for (const id of new Set([...Object.keys(from.cameras), ...Object.keys(next.cameras)])) {
    const before = from.cameras[id];
    const after = next.cameras[id];
    if (!after) {
      if (before) cameras[id] = null;
    } else if (!sameProfile(before, after)) {
      cameras[id] = after;
    }
  }
  if (Object.keys(cameras).length > 0) patch.cameras = cameras;
  if (!sameClasses(from.activeClasses, next.activeClasses)) {
    patch.activeClasses = next.activeClasses;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Why the retention settings cannot be saved, or null. Mirrors the server: the schema
 * (1..3650 whole days, modeDays >= continuousDays) and checkRetentionSettings
 * (modeDays <= eventRetentionDays).
 */
export function retentionProblem(
  settings: RetentionSettings,
  eventRetentionDays: number,
  nameOf: (cameraId: string) => string = (id) => id,
): string | null {
  const profiles: [string, RetentionProfile][] = [
    ["All cameras", settings.default],
    ...Object.entries(settings.cameras).map(([id, p]): [string, RetentionProfile] => [
      nameOf(id),
      p,
    ]),
  ];
  for (const [name, p] of profiles) {
    for (const days of [p.continuousDays, p.modeDays]) {
      if (!Number.isInteger(days) || days < 1 || days > RETENTION_MAX_DAYS) {
        return `${name}: days must be whole numbers from 1 to ${RETENTION_MAX_DAYS}.`;
      }
    }
    if (p.modeDays < p.continuousDays) {
      return `${name}: ${MODE_KEEPS[p.mode]} must be kept at least as long as everything.`;
    }
  }
  if (Number.isFinite(eventRetentionDays)) {
    const issue = checkRetentionSettings(settings, eventRetentionDays)[0];
    if (issue) {
      const cameraId = issue.path[0] === "cameras" ? String(issue.path[1]) : null;
      const name = cameraId === null ? "All cameras" : nameOf(cameraId);
      return `${name}: keep it at most ${eventRetentionDays} days, the time dog footage is kept (Event retention).`;
    }
  }
  if (!retentionSettingsSchema.safeParse(settings).success) {
    return "Some retention values are empty or out of range.";
  }
  return null;
}

/** One line describing a profile, e.g. "everything 3 days, footage with movement 30 days". */
export function describeProfile(p: RetentionProfile): string {
  const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);
  if (p.mode === "all" || p.modeDays === p.continuousDays) {
    return `Keeps everything ${days(p.continuousDays)}`;
  }
  return `Keeps everything ${days(p.continuousDays)}, ${MODE_KEEPS[p.mode]} ${days(p.modeDays)}`;
}

const MODE_HELP: Record<RetentionMode, string> = {
  all: "Every recording is kept for the same number of days.",
  motion:
    "After the first days, only recordings with movement are kept. Still scenes, like an empty garden at night, are deleted.",
  active_objects:
    "After the first days, only recordings where a person or an animal was moving are kept. Swaying plants and light changes do not count.",
};

const MODE_OPTIONS = (Object.keys(MODE_LABELS) as RetentionMode[]).map((value) => ({
  value,
  label: MODE_LABELS[value],
}));

function shown(n: number): number | "" {
  return Number.isFinite(n) ? n : "";
}

function parsed(text: string): number {
  return text === "" ? Number.NaN : Number(text);
}

export function ProfileFields({
  legend,
  value,
  eventRetentionDays,
  onChange,
}: {
  legend: string;
  value: RetentionProfile;
  eventRetentionDays: number;
  onChange: (next: RetentionProfile) => void;
}) {
  const setMode = (mode: RetentionMode) => {
    if (mode === "all") {
      // One number: keep the longer of the two so nothing is deleted earlier than before.
      const days = Number.isFinite(value.modeDays) ? value.modeDays : value.continuousDays;
      onChange({ mode, continuousDays: days, modeDays: days });
    } else {
      onChange({ ...value, mode });
    }
  };
  return (
    <fieldset className={styles["profile"]}>
      <legend>{legend}</legend>
      <SegmentedControl
        label={`${legend}: what to keep longer`}
        options={MODE_OPTIONS}
        value={value.mode}
        onChange={setMode}
        block
      />
      <p className={`${common["muted"]} ${styles["help"]}`}>{MODE_HELP[value.mode]}</p>
      <div className={styles["fields"]}>
        {value.mode === "all" ? (
          <label>
            Keep everything for (days)
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={Math.min(RETENTION_MAX_DAYS, eventRetentionDays || RETENTION_MAX_DAYS)}
              step={1}
              required
              value={shown(value.modeDays)}
              onChange={(e) => {
                const days = parsed(e.target.value);
                onChange({ ...value, continuousDays: days, modeDays: days });
              }}
            />
          </label>
        ) : (
          <>
            <label>
              Keep everything for (days)
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={RETENTION_MAX_DAYS}
                step={1}
                required
                value={shown(value.continuousDays)}
                onChange={(e) => onChange({ ...value, continuousDays: parsed(e.target.value) })}
              />
            </label>
            <label>
              Then keep {MODE_KEEPS[value.mode]} until (days)
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={Math.min(RETENTION_MAX_DAYS, eventRetentionDays || RETENTION_MAX_DAYS)}
                step={1}
                required
                value={shown(value.modeDays)}
                onChange={(e) => onChange({ ...value, modeDays: parsed(e.target.value) })}
              />
            </label>
          </>
        )}
      </div>
    </fieldset>
  );
}

export function RetentionFields({
  value,
  custom,
  retentionDays,
  eventRetentionDays,
  protectBarkFootage,
  cameras,
  onChange,
}: {
  value: RetentionDraft;
  /** Whether the server holds saved retention settings. */
  custom: boolean;
  retentionDays: number;
  eventRetentionDays: number;
  protectBarkFootage: boolean;
  cameras: readonly { id: string; name: string }[];
  onChange: (next: RetentionDraft) => void;
}) {
  const settings = effectiveRetention(value, retentionDays);
  const set = (next: Partial<RetentionSettings>) => onChange({ ...settings, ...next });
  const known = new Set(cameras.map((c) => c.id));
  const listed = [
    ...cameras,
    ...Object.keys(settings.cameras)
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: id })),
  ];
  const todays = isTodaysBehaviour(settings, retentionDays);
  const usesActive =
    settings.default.mode === "active_objects" ||
    Object.values(settings.cameras).some((p) => p.mode === "active_objects");

  return (
    <>
      <h2>Footage retention</h2>
      <p className={common["muted"]}>
        Choose how long recordings are kept. Everything is kept for the first days; after that you
        can keep only the recordings where something happened, so the disk holds weeks of the
        footage that matters instead of days of everything.
      </p>
      {value === null && !custom && (
        <p className={common["muted"]}>
          Following today's behaviour: everything is kept for {retentionDays} days ("Keep footage
          for" above).
        </p>
      )}
      {(value !== null || custom) && (
        <p className={common["muted"]}>These rules replace "Keep footage for" above.</p>
      )}

      <ProfileFields
        legend="All cameras"
        value={settings.default}
        eventRetentionDays={eventRetentionDays}
        onChange={(profile) => set({ default: profile })}
      />

      {listed.length > 0 && (
        <div className={styles["overrides"]}>
          {listed.map((camera) => {
            const own = settings.cameras[camera.id];
            return (
              <div key={camera.id} className={styles["override"]}>
                <label>
                  <input
                    type="checkbox"
                    checked={own !== undefined}
                    onChange={(e) => {
                      const cams = { ...settings.cameras };
                      if (e.target.checked) cams[camera.id] = { ...settings.default };
                      else delete cams[camera.id];
                      set({ cameras: cams });
                    }}
                  />{" "}
                  Own rules for {camera.name}
                </label>
                {own ? (
                  <ProfileFields
                    legend={camera.name}
                    value={own}
                    eventRetentionDays={eventRetentionDays}
                    onChange={(profile) =>
                      set({ cameras: { ...settings.cameras, [camera.id]: profile } })
                    }
                  />
                ) : (
                  <p className={`${common["muted"]} ${styles["help"]}`}>
                    Uses the rules for all cameras.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {usesActive && (
        <ClassChecks
          legend="Active objects are moving"
          value={settings.activeClasses}
          onChange={(activeClasses) => set({ activeClasses })}
        />
      )}

      <p className={common["muted"]}>
        Dog footage{protectBarkFootage ? " and barking" : ""} is always kept for{" "}
        {Number.isFinite(eventRetentionDays) ? eventRetentionDays : "-"} days (Event retention,
        under Analytics). Saved clips and labelled moments are kept until you remove them. When the
        disk runs low, still footage is deleted first and dog footage last.
      </p>
      <div className={styles["actions"]}>
        <button
          type="button"
          disabled={todays}
          onClick={() => onChange(custom ? defaultRetentionSettings(retentionDays) : null)}
        >
          Keep today's behaviour
        </button>
      </div>
    </>
  );
}
