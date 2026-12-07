import type { ReactNode } from "react";
import { cx } from "./Button.js";
import { Icon, type IconName } from "./icons.js";
import styles from "./ui.module.css";

export type ChipTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export interface ChipProps {
  children: ReactNode;
  /** Colour of a leading dot (e.g. a dog's colour from GET /api/dogs). */
  color?: string | undefined;
  tone?: ChipTone;
  icon?: IconName;
  className?: string | undefined;
  title?: string | undefined;
}

/** Static label chip. */
export function Chip({ children, color, tone = "neutral", icon, className, title }: ChipProps) {
  return (
    <span className={cx(styles["chip"], styles[`tone-${tone}`], className)} title={title}>
      {color ? <span className={styles["dot"]} style={{ background: color }} aria-hidden /> : null}
      {icon ? <Icon name={icon} size={14} /> : null}
      {children}
    </span>
  );
}

export interface FilterChipOption<T extends string> {
  value: T;
  label: ReactNode;
  color?: string | undefined;
  icon?: IconName;
  /** Optional count shown after the label. */
  count?: number;
}

interface FilterChipsBase<T extends string> {
  options: ReadonlyArray<FilterChipOption<T>>;
  /** Accessible name of the group. */
  label: string;
  className?: string | undefined;
}

export interface SingleFilterChipsProps<T extends string> extends FilterChipsBase<T> {
  multiple?: false;
  value: T | null;
  /** Pressing the selected chip clears it (null) unless `required`. */
  onChange: (value: T | null) => void;
  required?: boolean;
}

export interface MultiFilterChipsProps<T extends string> extends FilterChipsBase<T> {
  multiple: true;
  value: readonly T[];
  onChange: (value: T[]) => void;
}

export type FilterChipsProps<T extends string> =
  | SingleFilterChipsProps<T>
  | MultiFilterChipsProps<T>;

/** A row of aria-pressed toggle chips; scrolls horizontally on phones. */
export function FilterChips<T extends string>(props: FilterChipsProps<T>) {
  const { options, label, className } = props;
  const isOn = (v: T) => (props.multiple ? props.value.includes(v) : props.value === v);
  const toggle = (v: T) => {
    if (props.multiple) {
      const next = props.value.includes(v)
        ? props.value.filter((x) => x !== v)
        : options.map((o) => o.value).filter((x) => x === v || props.value.includes(x));
      props.onChange(next);
    } else if (props.value === v) {
      if (!props.required) props.onChange(null);
    } else {
      props.onChange(v);
    }
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a toggle row, not a form fieldset with a legend
    <div role="group" aria-label={label} className={cx(styles["chipRow"], className)}>
      {options.map((o) => {
        const on = isOn(o.value);
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            className={cx(styles["chip"], styles["chipToggle"], on && styles["chipOn"])}
            onClick={() => toggle(o.value)}
          >
            {o.color ? (
              <span className={styles["dot"]} style={{ background: o.color }} aria-hidden />
            ) : null}
            {o.icon ? <Icon name={o.icon} size={16} /> : null}
            {o.label}
            {o.count === undefined ? null : <span className={styles["chipCount"]}>{o.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
