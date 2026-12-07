import { useId } from "react";
import { cx } from "./Button.js";
import styles from "./ui.module.css";

export interface MiniBarsProps {
  values: readonly number[];
  /** One label per value (e.g. hour or day); used by the accessible table. */
  labels?: readonly string[];
  /** Index of the bar to emphasise (e.g. the current hour). */
  highlight?: number;
  /** CSS colour of the bars (default var(--accent)). */
  color?: string | undefined;
  /** Accessible name, rendered as the SVG <title> and the table caption. */
  title: string;
  /** Rendered height in px (default 48). */
  height?: number;
  /** Formats values in the accessible table. */
  formatValue?: (value: number) => string;
  className?: string | undefined;
}

const BAR_W = 8;
const GAP = 2;
const VIEW_H = 100;

/**
 * Tiny inline-SVG bar strip (no chart library, safe in the eager bundle). Colour comes through
 * the `color` CSS property and fill="currentColor", so no SVG style attribute is needed.
 */
export function MiniBars({
  values,
  labels,
  highlight,
  color,
  title,
  height = 48,
  formatValue = String,
  className,
}: MiniBarsProps) {
  const titleId = useId();
  const max = Math.max(0, ...values.filter(Number.isFinite));
  const width = Math.max(1, values.length * (BAR_W + GAP) - GAP);
  return (
    <figure className={cx(styles["miniBars"], className)}>
      <svg
        role="img"
        aria-labelledby={titleId}
        viewBox={`0 0 ${width} ${VIEW_H}`}
        preserveAspectRatio="none"
        width="100%"
        height={height}
        fill="currentColor"
        style={color ? { color } : undefined}
        className={styles["miniBarsSvg"]}
      >
        <title id={titleId}>{title}</title>
        {values.map((raw, i) => {
          const v = Number.isFinite(raw) && raw > 0 ? raw : 0;
          // Zero still draws a 2-unit baseline so the strip keeps its rhythm.
          const h = max > 0 ? Math.max(2, (v / max) * VIEW_H) : 2;
          return (
            <rect
              // biome-ignore lint/suspicious/noArrayIndexKey: bars are positional
              key={i}
              x={i * (BAR_W + GAP)}
              y={VIEW_H - h}
              width={BAR_W}
              height={h}
              rx={1.5}
              className={cx(
                styles["miniBar"],
                highlight === i && styles["miniBarOn"],
                v === 0 && styles["miniBarZero"],
              )}
            />
          );
        })}
      </svg>
      <table className="visually-hidden">
        <caption>{title}</caption>
        <tbody>
          {values.map((v, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
            <tr key={i}>
              <th scope="row">{labels?.[i] ?? String(i + 1)}</th>
              <td>{formatValue(v)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
