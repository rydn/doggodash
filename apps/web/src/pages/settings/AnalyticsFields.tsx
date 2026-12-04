// Analytics section of the settings form: what is detected, how sure the detector must be, how
// long events and the footage around them are kept, and bark detection (thresholds per kind,
// energy gate, attribution window). Also the class checkboxes the camera page reuses for
// per-camera overrides and zones.
import {
  type AnalyticsSettings,
  type AnalyticsSettingsPatch,
  type AudioSettings,
  type AudioSettingsPatch,
  analyticsSettingsSchema,
  BARK_KINDS,
  type BarkKind,
  DETECTION_CLASSES,
  type DetectionClass,
  type KindThresholdsPatch,
} from "@doggodash/shared/api";
import common from "../storage/Storage.module.css";
import styles from "./Settings.module.css";

export const CLASS_LABELS: Record<DetectionClass, string> = {
  dog: "Dogs",
  cat: "Cats",
  person: "People",
  bird: "Birds",
};

/** `list` with `cls` switched on or off, in the canonical class order. */
export function toggleClass(
  list: readonly DetectionClass[],
  cls: DetectionClass,
  on: boolean,
): DetectionClass[] {
  const set = new Set(list);
  if (on) set.add(cls);
  else set.delete(cls);
  return DETECTION_CLASSES.filter((c) => set.has(c));
}

/** Box areas are fractions of the frame; the form shows percent. Rounded to avoid float noise. */
export function toPercent(fraction: number): number {
  return Math.round(fraction * 1e8) / 1e6;
}

export function fromPercent(percent: number): number {
  return Math.round(percent * 1e6) / 1e8;
}

const sameClasses = (a: readonly DetectionClass[], b: readonly DetectionClass[]) =>
  a.length === b.length && a.every((c, i) => b[i] === c);

const NUMBER_KEYS = [
  "minScore",
  "threshold",
  "minArea",
  "maxArea",
  "eventRetentionDays",
  "trackRetentionDays",
  "sampleRetentionDays",
  "spoolMaxMb",
] as const;

/** Bark kind names in the settings and on the camera page. */
export const BARK_KIND_NAMES: Record<BarkKind, string> = {
  bark: "Bark",
  howl: "Howl",
  whine: "Whine",
  growl: "Growl",
};

const AUDIO_NUMBER_KEYS = ["gateDbfs", "attributionWindowS"] as const;

/** The audio fields of `next` that differ from `current` (thresholds per kind), or null. */
export function audioPatch(current: AudioSettings, next: AudioSettings): AudioSettingsPatch | null {
  const patch: AudioSettingsPatch = {};
  if (next.enabled !== current.enabled) patch.enabled = next.enabled;
  if (next.protectBarkFootage !== current.protectBarkFootage) {
    patch.protectBarkFootage = next.protectBarkFootage;
  }
  const sameKinds =
    current.kinds.length === next.kinds.length &&
    current.kinds.every((k, i) => next.kinds[i] === k);
  if (!sameKinds) patch.kinds = next.kinds;
  for (const key of AUDIO_NUMBER_KEYS) {
    if (!Object.is(current[key], next[key])) patch[key] = next[key];
  }
  const thresholds: KindThresholdsPatch = {};
  for (const kind of BARK_KINDS) {
    if (!Object.is(current.thresholds[kind], next.thresholds[kind])) {
      thresholds[kind] = next.thresholds[kind];
    }
  }
  if (Object.keys(thresholds).length > 0) patch.thresholds = thresholds;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** The analytics fields of `next` that differ from `current`, or null. */
export function analyticsPatch(
  current: AnalyticsSettings,
  next: AnalyticsSettings,
): AnalyticsSettingsPatch | null {
  const patch: AnalyticsSettingsPatch = {};
  if (!sameClasses(current.classes, next.classes)) patch.classes = next.classes;
  if (!sameClasses(current.protectedClasses, next.protectedClasses)) {
    patch.protectedClasses = next.protectedClasses;
  }
  for (const key of NUMBER_KEYS) {
    if (!Object.is(current[key], next[key])) patch[key] = next[key];
  }
  const audio = audioPatch(current.audio, next.audio);
  if (audio) patch.audio = audio;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the analytics settings cannot be saved, or null. */
export function analyticsProblem(a: AnalyticsSettings): string | null {
  if (a.classes.length === 0) return "Pick at least one kind of animal or person to detect.";
  if (a.audio.kinds.length === 0) return "Pick at least one kind of bark to listen for.";
  if (!analyticsSettingsSchema.safeParse(a).success) {
    return "Some analytics values are empty or out of range.";
  }
  if (a.minArea >= a.maxArea) return "The smallest box must be smaller than the largest box.";
  return null;
}

export function ClassChecks({
  legend,
  value,
  onChange,
  disabled = false,
}: {
  legend: string;
  value: readonly DetectionClass[];
  onChange: (next: DetectionClass[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className={styles["classes"]} disabled={disabled}>
      <legend>{legend}</legend>
      {DETECTION_CLASSES.map((cls) => (
        <label key={cls}>
          <input
            type="checkbox"
            checked={value.includes(cls)}
            onChange={(e) => onChange(toggleClass(value, cls, e.target.checked))}
          />{" "}
          {CLASS_LABELS[cls]}
        </label>
      ))}
    </fieldset>
  );
}

type NumberKey = (typeof NUMBER_KEYS)[number];

export function AnalyticsFields({
  value,
  onChange,
}: {
  value: AnalyticsSettings;
  onChange: (next: AnalyticsSettings) => void;
}) {
  const set = <K extends keyof AnalyticsSettings>(key: K, v: AnalyticsSettings[K]) =>
    onChange({ ...value, [key]: v });
  const number = (key: NumberKey, percent = false) => {
    const raw = value[key];
    const shown = percent && Number.isFinite(raw) ? toPercent(raw) : raw;
    return {
      value: Number.isFinite(shown) ? shown : "",
      onChange: (e: { target: { value: string } }) => {
        const n = e.target.value === "" ? Number.NaN : Number(e.target.value);
        set(key, percent && Number.isFinite(n) ? fromPercent(n) : n);
      },
    };
  };

  return (
    <>
      <h2>Analytics</h2>
      <ClassChecks
        legend="Detect"
        value={value.classes}
        onChange={(classes) => set("classes", classes)}
      />
      <div className={styles["fields"]}>
        <label>
          Score to start a track (0-1)
          <input type="number" min={0} max={1} step={0.05} required {...number("minScore")} />
        </label>
        <label>
          Score to confirm a track (0-1)
          <input type="number" min={0} max={1} step={0.05} required {...number("threshold")} />
        </label>
        <label>
          Smallest box (% of frame)
          <input type="number" min={0} max={100} step="any" required {...number("minArea", true)} />
        </label>
        <label>
          Largest box (% of frame)
          <input type="number" min={0} max={100} step="any" required {...number("maxArea", true)} />
        </label>
      </div>
      <p className={common["muted"]}>
        A track starts when a detection scores at least the start score and is kept once its recent
        scores reach the confirm score. Boxes smaller or larger than the limits are ignored.
      </p>

      <h2>Event retention</h2>
      <ClassChecks
        legend="Keep footage with these for longer"
        value={value.protectedClasses}
        onChange={(protectedClasses) => set("protectedClasses", protectedClasses)}
      />
      <div className={styles["fields"]}>
        <label>
          Keep that footage for (days)
          <input
            type="number"
            min={1}
            max={3650}
            step={1}
            required
            {...number("eventRetentionDays")}
          />
        </label>
        <label>
          Keep the event list for (days)
          <input
            type="number"
            min={1}
            max={3650}
            step={1}
            required
            {...number("trackRetentionDays")}
          />
        </label>
        <label>
          Keep positions within events for (days)
          <input
            type="number"
            min={1}
            max={365}
            step={1}
            required
            {...number("sampleRetentionDays")}
          />
        </label>
        <label>
          Outbox while the server is down (MB)
          <input type="number" min={16} max={4096} step={1} required {...number("spoolMaxMb")} />
        </label>
      </div>
      <p className={common["muted"]}>
        Recordings around events of the chosen kinds outlive the normal retention. The free-space
        guard can still delete them when the disk is nearly full.
      </p>

      <AudioFields value={value.audio} onChange={(audio) => set("audio", audio)} />
    </>
  );
}

/** A number input's value: NaN for an empty field (the form then reports a problem). */
const typed = (text: string) => (text === "" ? Number.NaN : Number(text));
const shown = (n: number) => (Number.isFinite(n) ? n : "");

function AudioFields({
  value,
  onChange,
}: {
  value: AudioSettings;
  onChange: (next: AudioSettings) => void;
}) {
  const set = <K extends keyof AudioSettings>(key: K, v: AudioSettings[K]) =>
    onChange({ ...value, [key]: v });
  const toggleKind = (kind: BarkKind, on: boolean) => {
    const kinds = new Set(value.kinds);
    if (on) kinds.add(kind);
    else kinds.delete(kind);
    set(
      "kinds",
      BARK_KINDS.filter((k) => kinds.has(k)),
    );
  };

  return (
    <>
      <h2>Bark detection</h2>
      <label>
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(e) => set("enabled", e.target.checked)}
        />{" "}
        Listen for barks on the cameras&apos; microphones
      </label>
      <fieldset className={styles["classes"]} disabled={!value.enabled}>
        <legend>Report</legend>
        {BARK_KINDS.map((kind) => (
          <label key={kind}>
            <input
              type="checkbox"
              checked={value.kinds.includes(kind)}
              onChange={(e) => toggleKind(kind, e.target.checked)}
            />{" "}
            {BARK_KIND_NAMES[kind]}
          </label>
        ))}
      </fieldset>
      <div className={styles["fields"]}>
        {BARK_KINDS.map((kind) => (
          <label key={kind}>
            {BARK_KIND_NAMES[kind]} threshold (0.05-0.99)
            <input
              type="number"
              min={0.05}
              max={0.99}
              step={0.01}
              required
              disabled={!value.enabled}
              value={shown(value.thresholds[kind])}
              onChange={(e) =>
                set("thresholds", { ...value.thresholds, [kind]: typed(e.target.value) })
              }
            />
          </label>
        ))}
        <label>
          Ignore sounds quieter than (dBFS)
          <input
            type="number"
            min={-90}
            max={-10}
            step={1}
            required
            disabled={!value.enabled}
            value={shown(value.gateDbfs)}
            onChange={(e) => set("gateDbfs", typed(e.target.value))}
          />
        </label>
        <label>
          Match barks to dog tracks within (seconds)
          <input
            type="number"
            min={1}
            max={30}
            step={1}
            required
            disabled={!value.enabled}
            value={shown(value.attributionWindowS)}
            onChange={(e) => set("attributionWindowS", typed(e.target.value))}
          />
        </label>
      </div>
      <label>
        <input
          type="checkbox"
          checked={value.protectBarkFootage}
          onChange={(e) => set("protectBarkFootage", e.target.checked)}
        />{" "}
        Keep footage around barks as long as event footage
      </label>
      <p className={common["muted"]}>
        A higher threshold reports fewer, surer barks. Quiet sounds below the gate are not analysed
        at all. A bark is credited to a dog the cameras saw within the match window.
      </p>
    </>
  );
}
