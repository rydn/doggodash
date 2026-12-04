// Anomaly chip of one metric (design-4 4.8): the headline flag as text ("3.0x usual"), both
// windows' median and MAD in its tooltip. Normal days show a quiet chip so the number of chips
// does not change from day to day.
import type { Flag, FlagState, MetricFlags } from "@doggodash/shared/api";
import styles from "./Stats.module.css";

/** Formats a metric value (durations or counts) for the tooltip. */
export type ValueFormat = (value: number) => string;

const STATE_WORDS: Readonly<Record<FlagState, string>> = {
  insufficient: "not enough history",
  normal: "usual",
  high: "above usual",
  low: "below usual",
};

function ratioText(flag: Flag): string | null {
  return flag.ratio === null ? null : `${flag.ratio.toFixed(1)}x usual`;
}

/** The chip's label: "3.0x usual", "new", "0.3x usual", "usual" or "learning". */
export function flagLabel(flag: Flag): string {
  switch (flag.state) {
    case "high":
      return ratioText(flag) ?? "new";
    case "low":
      return ratioText(flag) ?? "below usual";
    case "normal":
      return "usual";
    case "insufficient":
      return "learning";
  }
}

function windowLine(flag: Flag, format: ValueFormat): string {
  const days = `${flag.validDays} valid day${flag.validDays === 1 ? "" : "s"}`;
  if (flag.state === "insufficient")
    return `${flag.window}-day: ${STATE_WORDS.insufficient} (${days})`;
  return `${flag.window}-day: median ${format(flag.median)}, MAD ${format(flag.mad)} (${days}), ${STATE_WORDS[flag.state]}`;
}

/** The chip's label, tone and tooltip lines. */
export function flagChipText(
  flags: MetricFlags,
  format: ValueFormat,
): { label: string; state: FlagState; title: string } {
  return {
    label: flagLabel(flags.headline),
    state: flags.headline.state,
    title: [windowLine(flags.w7, format), windowLine(flags.w28, format)].join("\n"),
  };
}

export function FlagChip({ flags, format }: { flags: MetricFlags; format: ValueFormat }) {
  const { label, state, title } = flagChipText(flags, format);
  return (
    <span className={`${styles["chip"]} ${styles[`flag-${state}`]}`} title={title}>
      {label}
    </span>
  );
}
