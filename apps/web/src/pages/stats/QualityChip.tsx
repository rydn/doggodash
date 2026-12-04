// Data quality beside every statistic (design-4 4.6): a chip with the grade, the numbers in its
// tooltip. Never hidden: a quiet day and a camera outage must not look the same.
import type { Quality, QualityGrade } from "@doggodash/shared/api";
import styles from "./Stats.module.css";

export const QUALITY_LABELS: Readonly<Record<QualityGrade, string>> = {
  good: "Good data",
  partial: "Partial data",
  poor: "Poor coverage",
  none: "No data",
};

function percent(share: number | null): string {
  return share === null ? "n/a" : `${Math.round(share * 100)}%`;
}

/** Which coverage the statistic depends on: vision (analysed) or audio (listening). */
export type QualityBasis = "vision" | "audio";

/** The chip's label and tooltip lines. */
export function qualityChipText(
  quality: Quality,
  basis: QualityBasis = "vision",
): { label: string; title: string } {
  const lines = [
    basis === "audio"
      ? `Listening ${percent(quality.listening)} of the day`
      : `Analysed ${percent(quality.analysed)} of the day`,
    `Cameras online ${percent(quality.uptime)}`,
    basis === "audio"
      ? `Analysed ${percent(quality.analysed)}`
      : `Listening ${percent(quality.listening)}`,
    `Identified ${percent(quality.identified)} of ${quality.tracks} dog tracks`,
    `${quality.unknown} unknown, ${quality.hidden} held out for review, ${quality.corrections} corrected`,
  ];
  if (quality.partial) lines.push("Partly from an older build (its source was pruned)");
  const label = QUALITY_LABELS[quality.grade] + (quality.partial ? " *" : "");
  return { label, title: lines.join("\n") };
}

export function QualityChip({
  quality,
  basis = "vision",
}: {
  quality: Quality;
  basis?: QualityBasis;
}) {
  const { label, title } = qualityChipText(quality, basis);
  return (
    <span className={`${styles["chip"]} ${styles[`quality-${quality.grade}`]}`} title={title}>
      {label}
    </span>
  );
}

/** The overlay text a chart shows over poor or missing data (null: none). */
export function coverageNotice(grade: QualityGrade): string | null {
  if (grade === "none") return "No data for this period";
  if (grade === "poor") return "Poor coverage: the numbers undercount";
  return null;
}

/** Grade of a coverage share, with the thresholds of the server (design-4 4.6). */
export function gradeOf(share: number | null): QualityGrade {
  if (share === null) return "none";
  if (share >= 0.95) return "good";
  if (share >= 0.7) return "partial";
  return "poor";
}

/**
 * One grade for a range of days: the mean of the relevant coverage over the days that expected
 * any (days without a row count as nothing expected).
 */
export function rangeGrade(
  qualities: readonly Quality[],
  basis: QualityBasis = "vision",
): QualityGrade {
  const shares = qualities
    .map((q) => (basis === "audio" ? q.listening : q.analysed))
    .filter((s): s is number => s !== null);
  if (shares.length === 0) return "none";
  return gradeOf(shares.reduce((a, b) => a + b, 0) / shares.length);
}
