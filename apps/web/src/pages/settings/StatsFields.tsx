// Statistics section of the settings form: night window, anomaly detection sensitivity,
// alert thresholds and the evening digest hour (patch only: the hour select sits next to the
// digest toggle in the Notifications card).
import {
  type StatsSettings,
  type StatsSettingsPatch,
  statsSettingsSchema,
  UNKNOWN_ANIMAL_KINDS,
} from "@doggodash/shared/api";
import common from "../storage/Storage.module.css";
import styles from "./Settings.module.css";

interface NumberField {
  key: keyof StatsSettings | "alertLongBarkMinS" | "alertUnknownAnimalMinS" | "alertMaxPerHour";
  label: string;
  min: number;
  max: number;
  step: number | "any";
}

const NUMBER_FIELDS: readonly NumberField[] = [
  { key: "alertLongBarkMinS", label: "Long bark alert at (seconds)", min: 30, max: 3600, step: 1 },
  {
    key: "alertUnknownAnimalMinS",
    label: "Unknown animal alert at (seconds)",
    min: 1,
    max: 600,
    step: 1,
  },
  {
    key: "alertMaxPerHour",
    label: "Maximum alerts per hour",
    min: 1,
    max: 60,
    step: 1,
  },
];

/** The stats fields of `next` that differ from `current`, or null. */
export function statsPatch(current: StatsSettings, next: StatsSettings): StatsSettingsPatch | null {
  const patch: StatsSettingsPatch = {};

  // Night window
  if (
    current.night.startHour !== next.night.startHour ||
    current.night.endHour !== next.night.endHour
  ) {
    patch.night = { startHour: next.night.startHour, endHour: next.night.endHour };
  }

  // Anomaly settings
  const anomaly: NonNullable<StatsSettingsPatch["anomaly"]> = {};
  if (current.anomaly.k !== next.anomaly.k) anomaly.k = next.anomaly.k;
  if (current.anomaly.minRatio !== next.anomaly.minRatio) anomaly.minRatio = next.anomaly.minRatio;
  if (current.anomaly.minCoverage !== next.anomaly.minCoverage) {
    anomaly.minCoverage = next.anomaly.minCoverage;
  }
  if (current.anomaly.minDays7 !== next.anomaly.minDays7) anomaly.minDays7 = next.anomaly.minDays7;
  if (current.anomaly.minDays28 !== next.anomaly.minDays28)
    anomaly.minDays28 = next.anomaly.minDays28;
  if (Object.keys(anomaly).length > 0) patch.anomaly = anomaly;

  // Alert settings
  const alerts: NonNullable<StatsSettingsPatch["alerts"]> = {};
  if (current.alerts.longBarkMinS !== next.alerts.longBarkMinS) {
    alerts.longBarkMinS = next.alerts.longBarkMinS;
  }
  const sameKinds =
    current.alerts.unknownAnimalKinds.length === next.alerts.unknownAnimalKinds.length &&
    current.alerts.unknownAnimalKinds.every((k, i) => next.alerts.unknownAnimalKinds[i] === k);
  if (!sameKinds) alerts.unknownAnimalKinds = next.alerts.unknownAnimalKinds;
  if (current.alerts.unknownAnimalMinS !== next.alerts.unknownAnimalMinS) {
    alerts.unknownAnimalMinS = next.alerts.unknownAnimalMinS;
  }
  if (current.alerts.maxPerHour !== next.alerts.maxPerHour) {
    alerts.maxPerHour = next.alerts.maxPerHour;
  }

  // Quiet hours
  const currentQuietHours = current.alerts.quietHours;
  const nextQuietHours = next.alerts.quietHours;
  if (
    (currentQuietHours === null && nextQuietHours !== null) ||
    (currentQuietHours !== null && nextQuietHours === null) ||
    (currentQuietHours !== null &&
      nextQuietHours !== null &&
      (currentQuietHours.startHour !== nextQuietHours.startHour ||
        currentQuietHours.endHour !== nextQuietHours.endHour))
  ) {
    alerts.quietHours = nextQuietHours;
  }

  if (Object.keys(alerts).length > 0) patch.alerts = alerts;

  // Evening digest hour
  if (current.digestHour !== next.digestHour) patch.digestHour = next.digestHour;

  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the stats settings cannot be saved, or null. */
export function statsProblem(s: StatsSettings): string | null {
  if (s.night.startHour === s.night.endHour) return "Night window hours must differ.";
  if (s.anomaly.minDays7 >= s.anomaly.minDays28) {
    return "7-day minimum must be less than 28-day minimum.";
  }
  if (!statsSettingsSchema.safeParse(s).success) {
    return "Some statistics values are empty or out of range.";
  }
  return null;
}

/** Raw value to the shown number, free of float noise. */
function shownValue(raw: number): number | "" {
  return Number.isFinite(raw) ? Math.round(raw * 1e6) / 1e6 : "";
}

/** Typed text back to a raw value (NaN for an empty field). */
function rawValue(text: string): number {
  return text === "" ? Number.NaN : Number(text);
}

export function StatsFields({
  value,
  onChange,
}: {
  value: StatsSettings;
  onChange: (next: StatsSettings) => void;
}) {
  const setTop = <K extends keyof StatsSettings>(key: K, v: StatsSettings[K]) =>
    onChange({ ...value, [key]: v });
  const setNight = (key: "startHour" | "endHour", v: number) =>
    setTop("night", { ...value.night, [key]: v });
  const setAnomaly = <K extends keyof StatsSettings["anomaly"]>(
    key: K,
    v: StatsSettings["anomaly"][K],
  ) => setTop("anomaly", { ...value.anomaly, [key]: v });
  const setAlerts = <K extends keyof StatsSettings["alerts"]>(
    key: K,
    v: StatsSettings["alerts"][K],
  ) => setTop("alerts", { ...value.alerts, [key]: v });

  const toggleUnknownKind = (kind: (typeof UNKNOWN_ANIMAL_KINDS)[number], on: boolean) => {
    const kinds = new Set(value.alerts.unknownAnimalKinds);
    if (on) kinds.add(kind);
    else kinds.delete(kind);
    setAlerts(
      "unknownAnimalKinds",
      UNKNOWN_ANIMAL_KINDS.filter((k) => kinds.has(k)),
    );
  };

  return (
    <>
      <h2>Statistics</h2>

      <h3>Night window</h3>
      <div className={styles["fields"]}>
        <label>
          Night starts at (hour, 0-23)
          <input
            type="number"
            min={0}
            max={23}
            step={1}
            required
            value={value.night.startHour}
            onChange={(e) => setNight("startHour", rawValue(e.target.value))}
          />
        </label>
        <label>
          Night ends at (hour, 0-23)
          <input
            type="number"
            min={0}
            max={23}
            step={1}
            required
            value={value.night.endHour}
            onChange={(e) => setNight("endHour", rawValue(e.target.value))}
          />
        </label>
      </div>
      <p className={common["muted"]}>
        The night window is used for heatmaps and alerts sent silently during quiet hours. It wraps
        midnight when the end is earlier than the start.
      </p>

      <h3>Anomaly sensitivity</h3>
      <div className={styles["fields"]}>
        <label>
          Z-score threshold (2-10)
          <input
            type="number"
            min={2}
            max={10}
            step={0.1}
            required
            value={shownValue(value.anomaly.k)}
            onChange={(e) => setAnomaly("k", rawValue(e.target.value))}
          />
        </label>
        <label>
          Ratio threshold (1-10)
          <input
            type="number"
            min={1}
            max={10}
            step={0.1}
            required
            value={shownValue(value.anomaly.minRatio)}
            onChange={(e) => setAnomaly("minRatio", rawValue(e.target.value))}
          />
        </label>
        <label>
          Minimum coverage (0-1)
          <input
            type="number"
            min={0}
            max={1}
            step={0.05}
            required
            value={shownValue(value.anomaly.minCoverage)}
            onChange={(e) => setAnomaly("minCoverage", rawValue(e.target.value))}
          />
        </label>
        <label>
          Minimum 7-day history (3-7 days)
          <input
            type="number"
            min={3}
            max={7}
            step={1}
            required
            value={value.anomaly.minDays7}
            onChange={(e) => setAnomaly("minDays7", rawValue(e.target.value))}
          />
        </label>
        <label>
          Minimum 28-day history (7-28 days)
          <input
            type="number"
            min={7}
            max={28}
            step={1}
            required
            value={value.anomaly.minDays28}
            onChange={(e) => setAnomaly("minDays28", rawValue(e.target.value))}
          />
        </label>
      </div>
      <p className={common["muted"]}>
        A higher z-score threshold flags fewer anomalies. The ratio threshold is how many times
        above or below the median a value must be. Coverage and history determine when a flag is
        reliable enough to send.
      </p>

      <h3>Alert thresholds</h3>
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
              value={shownValue(
                f.key === "alertLongBarkMinS"
                  ? value.alerts.longBarkMinS
                  : f.key === "alertUnknownAnimalMinS"
                    ? value.alerts.unknownAnimalMinS
                    : value.alerts.maxPerHour,
              )}
              onChange={(e) => {
                const v = rawValue(e.target.value);
                if (f.key === "alertLongBarkMinS") setAlerts("longBarkMinS", v);
                else if (f.key === "alertUnknownAnimalMinS") setAlerts("unknownAnimalMinS", v);
                else setAlerts("maxPerHour", v);
              }}
            />
          </label>
        ))}
      </div>

      <fieldset className={styles["classes"]}>
        <legend>Alert for unknown animals of these kinds</legend>
        {UNKNOWN_ANIMAL_KINDS.map((kind) => (
          <label key={kind}>
            <input
              type="checkbox"
              checked={value.alerts.unknownAnimalKinds.includes(kind)}
              onChange={(e) => toggleUnknownKind(kind, e.target.checked)}
            />{" "}
            {kind.charAt(0).toUpperCase() + kind.slice(1)}
          </label>
        ))}
      </fieldset>

      <h3>Quiet hours</h3>
      <label>
        <input
          type="checkbox"
          checked={value.alerts.quietHours !== null}
          onChange={(e) => {
            if (e.target.checked) {
              setAlerts("quietHours", { startHour: 22, endHour: 8 });
            } else {
              setAlerts("quietHours", null);
            }
          }}
        />{" "}
        Enable quiet hours (alerts sent silently)
      </label>
      {value.alerts.quietHours && (
        <div className={styles["fields"]}>
          <label>
            Quiet hours start at (hour, 0-23)
            <input
              type="number"
              min={0}
              max={23}
              step={1}
              required
              value={value.alerts.quietHours.startHour}
              onChange={(e) => {
                const qh = value.alerts.quietHours;
                if (qh) setAlerts("quietHours", { ...qh, startHour: rawValue(e.target.value) });
              }}
            />
          </label>
          <label>
            Quiet hours end at (hour, 0-23)
            <input
              type="number"
              min={0}
              max={23}
              step={1}
              required
              value={value.alerts.quietHours.endHour}
              onChange={(e) => {
                const qh = value.alerts.quietHours;
                if (qh) setAlerts("quietHours", { ...qh, endHour: rawValue(e.target.value) });
              }}
            />
          </label>
        </div>
      )}
      <p className={common["muted"]}>
        Alerts sent during quiet hours are delivered silently (lower priority). Quiet hours wrap
        midnight when the end is earlier than the start.
      </p>
    </>
  );
}
