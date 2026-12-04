// Dog identity and activity section of the settings form: when an embedding votes and how many
// votes name a dog, the activity and playing thresholds, and how often crops are embedded.
// Defaults and ranges come from the shared schema; the form only validates through it.
import {
  type AnalyticsSettings,
  type EmbedSettings,
  type EmbedSettingsPatch,
  type IdentitySettings,
  type IdentitySettingsPatch,
  identitySettingsSchema,
} from "@doggodash/shared/api";
import common from "../storage/Storage.module.css";
import styles from "./Settings.module.css";

type NumberKey = {
  [K in keyof IdentitySettings]: IdentitySettings[K] extends number ? K : never;
}[keyof IdentitySettings];
type EmbedNumberKey = {
  [K in keyof EmbedSettings]: EmbedSettings[K] extends number ? K : never;
}[keyof EmbedSettings];

interface NumberField<K extends string> {
  key: K;
  label: string;
  min: number;
  max: number;
  step: number | "any";
  /** The form shows raw / scale (milliseconds are shown as seconds). */
  scale?: number;
}

const MATCH_FIELDS: readonly NumberField<NumberKey>[] = [
  { key: "minScore", label: "Minimum similarity for a vote (0-1)", min: 0, max: 1, step: 0.01 },
  { key: "minMargin", label: "Lead over the second best dog (0-1)", min: 0, max: 1, step: 0.01 },
  { key: "minVotes", label: "Votes a track needs", min: 1, max: 50, step: 1 },
  {
    key: "minShare",
    label: "Share of votes the winner needs (0.5-1)",
    min: 0.5,
    max: 1,
    step: 0.05,
  },
  { key: "minGallery", label: "Labelled crops per dog and lighting", min: 1, max: 100, step: 1 },
  { key: "evalTarget", label: "Evaluation target accuracy (0.5-1)", min: 0.5, max: 1, step: 0.01 },
];

const ACTIVITY_FIELDS: readonly NumberField<NumberKey>[] = [
  { key: "walkSpeed", label: "Walking from (body lengths/s)", min: 0.05, max: 10, step: "any" },
  { key: "runSpeed", label: "Running from (body lengths/s)", min: 0.1, max: 30, step: "any" },
  {
    key: "minSegmentMs",
    label: "Shortest activity segment (s)",
    min: 0,
    max: 60,
    step: "any",
    scale: 1000,
  },
  { key: "closeBl", label: "Playing: closer than (body lengths)", min: 0.1, max: 10, step: "any" },
  {
    key: "relSpeedBl",
    label: "Playing: relative speed (body lengths/s)",
    min: 0.1,
    max: 10,
    step: "any",
  },
  { key: "minPlayMs", label: "Shortest play (s)", min: 0, max: 120, step: "any", scale: 1000 },
  {
    key: "visitGapMs",
    label: "Merge zone visits across gaps up to (s)",
    min: 0,
    max: 600,
    step: "any",
    scale: 1000,
  },
  {
    key: "transitionGapMs",
    label: "Count a zone change within (s)",
    min: 0,
    max: 3600,
    step: "any",
    scale: 1000,
  },
];

const EMBED_FIELDS: readonly NumberField<EmbedNumberKey>[] = [
  {
    key: "intervalMs",
    label: "Embed every (s) at first",
    min: 0.25,
    max: 60,
    step: "any",
    scale: 1000,
  },
  { key: "burst", label: "Embeddings at that pace", min: 0, max: 50, step: 1 },
  { key: "steadyIntervalMs", label: "Then every (s)", min: 1, max: 600, step: "any", scale: 1000 },
  {
    key: "stationaryIntervalMs",
    label: "While resting every (s)",
    min: 1,
    max: 3600,
    step: "any",
    scale: 1000,
  },
  { key: "maxPerTrack", label: "Most embeddings per track", min: 1, max: 500, step: 1 },
  { key: "minCropPx", label: "Smallest crop (px tall)", min: 16, max: 1024, step: 1 },
  {
    key: "maxPerSecond",
    label: "Most embeddings per second, all cameras",
    min: 0.1,
    max: 20,
    step: "any",
  },
];

const NUMBER_KEYS: readonly NumberKey[] = [...MATCH_FIELDS, ...ACTIVITY_FIELDS].map((f) => f.key);
const EMBED_KEYS: readonly EmbedNumberKey[] = EMBED_FIELDS.map((f) => f.key);

/** The identity fields of `next` that differ from `current` (embed key by key), or null. */
export function identityPatch(
  current: IdentitySettings,
  next: IdentitySettings,
): IdentitySettingsPatch | null {
  const patch: IdentitySettingsPatch = {};
  if (current.enabled !== next.enabled) patch.enabled = next.enabled;
  if (current.galleryFromCorrections !== next.galleryFromCorrections) {
    patch.galleryFromCorrections = next.galleryFromCorrections;
  }
  for (const key of NUMBER_KEYS) {
    if (!Object.is(current[key], next[key])) patch[key] = next[key];
  }
  const embed: EmbedSettingsPatch = {};
  if (current.embed.enabled !== next.embed.enabled) embed.enabled = next.embed.enabled;
  for (const key of EMBED_KEYS) {
    if (!Object.is(current.embed[key], next.embed[key])) embed[key] = next.embed[key];
  }
  if (Object.keys(embed).length > 0) patch.embed = embed;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the identity settings cannot be saved, or null. */
export function identityProblem(s: IdentitySettings): string | null {
  if (s.runSpeed <= s.walkSpeed) return "Running must start above the walking speed.";
  if (!identitySettingsSchema.safeParse(s).success) {
    return "Some dog identity values are empty or out of range.";
  }
  return null;
}

/** Raw value to the shown number, free of float noise. */
export function shownValue(raw: number, scale = 1): number | "" {
  return Number.isFinite(raw) ? Math.round((raw / scale) * 1e6) / 1e6 : "";
}

/** Typed text back to a raw value (NaN for an empty field; whole numbers for scaled ms). */
export function rawValue(text: string, scale = 1): number {
  if (text === "") return Number.NaN;
  const n = Number(text);
  return scale === 1 ? n : Math.round(n * scale);
}

export function IdentityFields({
  value,
  onChange,
}: {
  value: AnalyticsSettings["identity"];
  onChange: (next: AnalyticsSettings["identity"]) => void;
}) {
  const setTop = <K extends keyof IdentitySettings>(key: K, v: IdentitySettings[K]) =>
    onChange({ ...value, [key]: v });
  const setEmbed = <K extends keyof EmbedSettings>(key: K, v: EmbedSettings[K]) =>
    onChange({ ...value, embed: { ...value.embed, [key]: v } });
  const off = !value.enabled;

  return (
    <>
      <h2>Dog identity</h2>
      <label>
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(e) => setTop("enabled", e.target.checked)}
        />{" "}
        Tell the dogs apart (needs labelled crops)
      </label>
      <label>
        <input
          type="checkbox"
          checked={value.galleryFromCorrections}
          disabled={off}
          onChange={(e) => setTop("galleryFromCorrections", e.target.checked)}
        />{" "}
        Learn from tracks I correct
      </label>
      <div className={styles["fields"]}>
        {MATCH_FIELDS.map((f) => (
          <label key={f.key}>
            {f.label}
            <input
              type="number"
              min={f.min}
              max={f.max}
              step={f.step}
              required
              disabled={off}
              value={shownValue(value[f.key], f.scale)}
              onChange={(e) => setTop(f.key, rawValue(e.target.value, f.scale))}
            />
          </label>
        ))}
      </div>
      <p className={common["muted"]}>
        A crop votes for the dog it resembles most when the similarity reaches the minimum and the
        lead holds. A track is named when enough votes agree; otherwise it stays unknown.
      </p>

      <h2>Activity and play</h2>
      <div className={styles["fields"]}>
        {ACTIVITY_FIELDS.map((f) => (
          <label key={f.key}>
            {f.label}
            <input
              type="number"
              min={f.min}
              max={f.max}
              step={f.step}
              required
              disabled={off}
              value={shownValue(value[f.key], f.scale)}
              onChange={(e) => setTop(f.key, rawValue(e.target.value, f.scale))}
            />
          </label>
        ))}
      </div>
      <p className={common["muted"]}>
        Speeds are in body lengths per second, so they hold for any camera distance. Two dogs count
        as playing when they stay close and move relative to each other for the shortest play.
      </p>

      <h2>Crop embedding</h2>
      <label>
        <input
          type="checkbox"
          checked={value.embed.enabled}
          disabled={off}
          onChange={(e) => setEmbed("enabled", e.target.checked)}
        />{" "}
        Embed crops of dog tracks
      </label>
      <div className={styles["fields"]}>
        {EMBED_FIELDS.map((f) => (
          <label key={f.key}>
            {f.label}
            <input
              type="number"
              min={f.min}
              max={f.max}
              step={f.step}
              required
              disabled={off || !value.embed.enabled}
              value={shownValue(value.embed[f.key], f.scale)}
              onChange={(e) => setEmbed(f.key, rawValue(e.target.value, f.scale))}
            />
          </label>
        ))}
      </div>
    </>
  );
}
