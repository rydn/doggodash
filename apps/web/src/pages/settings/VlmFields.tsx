// Captions section of the settings form (phase 6): the local vision-language model that writes
// a short caption for longer events and barks. Off by default. Saved through PATCH
// /api/vlm/settings (not PATCH /api/settings), after the other settings.
import { type VlmSettings, type VlmSettingsPatch, vlmSettingsSchema } from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import common from "../storage/Storage.module.css";
import { rawValue, shownValue } from "./IdentityFields.js";
import styles from "./Settings.module.css";

type BoolKey = "enabled" | "captionTracks" | "captionBarks";
type NumberKey = Exclude<keyof VlmSettings, BoolKey>;

const BOOL_KEYS: readonly BoolKey[] = ["enabled", "captionTracks", "captionBarks"];

const NUMBER_FIELDS: readonly {
  key: NumberKey;
  label: string;
  min: number;
  max: number;
  step: number | "any";
}[] = [
  { key: "minEventSeconds", label: "Caption events of at least (s)", min: 1, max: 600, step: 1 },
  { key: "maxJobsPerHour", label: "Most captions per hour", min: 1, max: 120, step: 1 },
  { key: "idleStopMinutes", label: "Stop the model after idle (min)", min: 1, max: 240, step: 1 },
  {
    key: "weakLabelMinScore",
    label: "Caption score that counts as a training hint (0.5-1)",
    min: 0.5,
    max: 1,
    step: 0.01,
  },
];

/** The VLM fields of `next` that differ from `current`, or null. */
export function vlmPatch(current: VlmSettings, next: VlmSettings): VlmSettingsPatch | null {
  const patch: VlmSettingsPatch = {};
  for (const key of BOOL_KEYS) {
    if (current[key] !== next[key]) patch[key] = next[key];
  }
  for (const { key } of NUMBER_FIELDS) {
    if (!Object.is(current[key], next[key])) patch[key] = next[key];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the VLM settings cannot be saved, or null. */
export function vlmProblem(s: VlmSettings): string | null {
  return vlmSettingsSchema.safeParse(s).success
    ? null
    : "Some caption values are empty or out of range.";
}

export function VlmFields({
  value,
  onChange,
}: {
  value: VlmSettings;
  onChange: (next: VlmSettings) => void;
}) {
  const off = !value.enabled;
  const check = (key: BoolKey, label: string, disabled = false) => (
    <label>
      <input
        type="checkbox"
        checked={value[key]}
        disabled={disabled}
        onChange={(e) => onChange({ ...value, [key]: e.target.checked })}
      />{" "}
      {label}
    </label>
  );
  return (
    <>
      <h2>Auto captions</h2>
      <p className={common["muted"]}>
        A small vision-language model on this computer writes one sentence about longer events and
        barks. It runs only when there is work and stops when idle. Captions are notes: they can be
        wrong and never hide anything. Its state is on the <Link to="/health">health page</Link>.
      </p>
      {check("enabled", "Write auto captions (needs the model installed)")}
      {check("captionTracks", "Caption dog events", off)}
      {check("captionBarks", "Caption barks", off)}
      <div className={styles["fields"]}>
        {NUMBER_FIELDS.map((f) => (
          <label key={f.key}>
            {f.label}
            <input
              type="number"
              min={f.min}
              max={f.max}
              step={f.step}
              required
              disabled={off}
              value={shownValue(value[f.key])}
              onChange={(e) => onChange({ ...value, [f.key]: rawValue(e.target.value) })}
            />
          </label>
        ))}
      </div>
    </>
  );
}
