// Behaviour section of the settings form (phase 6): how often dog tracks are sampled for the
// behaviour model, how long samples are kept, and when windows open and close a behaviour
// segment. Saved with the analytics settings (PATCH /api/settings, analytics.behaviour).
import {
  type BehaviourSettings,
  type BehaviourSettingsPatch,
  behaviourSettingsSchema,
} from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import common from "../storage/Storage.module.css";
import { rawValue, shownValue } from "./IdentityFields.js";
import styles from "./Settings.module.css";

type NumberKey = keyof BehaviourSettings;

interface NumberField {
  key: NumberKey;
  label: string;
  min: number;
  max: number;
  step: number | "any";
}

const SAMPLE_FIELDS: readonly NumberField[] = [
  {
    key: "sampleHz",
    label: "Samples per second of a dog track (0 = off)",
    min: 0,
    max: 4,
    step: "any",
  },
  {
    key: "maxPerSecond",
    label: "Most samples per second, all cameras",
    min: 0.1,
    max: 20,
    step: "any",
  },
  { key: "sampleRetentionDays", label: "Keep samples for (days)", min: 1, max: 365, step: 1 },
];

const SEGMENT_FIELDS: readonly NumberField[] = [
  { key: "enterScore", label: "Score that starts a behaviour (0-1)", min: 0, max: 1, step: 0.01 },
  { key: "enterWindows", label: "Windows in a row to start it", min: 1, max: 10, step: 1 },
  { key: "leaveScore", label: "Score below which it ends (0-1)", min: 0, max: 1, step: 0.01 },
];

const KEYS: readonly NumberKey[] = [...SAMPLE_FIELDS, ...SEGMENT_FIELDS].map((f) => f.key);

/** The behaviour fields of `next` that differ from `current`, or null. */
export function behaviourPatch(
  current: BehaviourSettings,
  next: BehaviourSettings,
): BehaviourSettingsPatch | null {
  const patch: BehaviourSettingsPatch = {};
  for (const key of KEYS) {
    if (!Object.is(current[key], next[key])) patch[key] = next[key];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the behaviour settings cannot be saved, or null. */
export function behaviourProblem(s: BehaviourSettings): string | null {
  if (s.leaveScore > s.enterScore) {
    return "The behaviour end score must not be above its start score.";
  }
  if (!behaviourSettingsSchema.safeParse(s).success) {
    return "Some behaviour values are empty or out of range.";
  }
  return null;
}

function Fields({
  fields,
  value,
  onChange,
}: {
  fields: readonly NumberField[];
  value: BehaviourSettings;
  onChange: (next: BehaviourSettings) => void;
}) {
  return (
    <div className={styles["fields"]}>
      {fields.map((f) => (
        <label key={f.key}>
          {f.label}
          <input
            type="number"
            min={f.min}
            max={f.max}
            step={f.step}
            required
            value={shownValue(value[f.key])}
            onChange={(e) => onChange({ ...value, [f.key]: rawValue(e.target.value) })}
          />
        </label>
      ))}
    </div>
  );
}

export function BehaviourFields({
  value,
  onChange,
}: {
  value: BehaviourSettings;
  onChange: (next: BehaviourSettings) => void;
}) {
  return (
    <>
      <h2>Behaviour</h2>
      <p className={common["muted"]}>
        Recognises eating, digging and toileting from short windows of a dog track once a behaviour
        model is installed. Label windows in the{" "}
        <Link to="/behaviour/review">behaviour review</Link> to train and check it.
      </p>
      <Fields fields={SAMPLE_FIELDS} value={value} onChange={onChange} />
      <Fields fields={SEGMENT_FIELDS} value={value} onChange={onChange} />
      <p className={common["muted"]}>
        A behaviour starts after enough windows in a row score above the start score and ends when
        the score falls below the end score.
      </p>
    </>
  );
}
