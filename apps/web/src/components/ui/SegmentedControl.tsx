import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { cx } from "./Button.js";
import { Icon, type IconName } from "./icons.js";
import styles from "./ui.module.css";

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: IconName;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<SegmentOption<T>>;
  value: T;
  onChange: (value: T) => void;
  /** Accessible name of the radiogroup. */
  label: string;
  /** Stretch segments to fill the width. */
  block?: boolean;
  className?: string | undefined;
}

/** Radiogroup of segments with roving focus: arrow keys, Home and End move and select. */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  block = false,
  className,
}: SegmentedControlProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const current = options.findIndex((o) => o.value === value);
  const focusable = current >= 0 && !options[current]?.disabled ? current : (enabled[0] ?? -1);

  const select = (index: number) => {
    const option = options[index];
    if (!option) return;
    refs.current[index]?.focus();
    if (option.value !== value) onChange(option.value);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (enabled.length === 0) return;
    const pos = Math.max(0, enabled.indexOf(focusable));
    let next: number | undefined;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = enabled[(pos + 1) % enabled.length];
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = enabled[(pos - 1 + enabled.length) % enabled.length];
        break;
      case "Home":
        next = enabled[0];
        break;
      case "End":
        next = enabled[enabled.length - 1];
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next !== undefined) select(next);
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cx(styles["segmented"], block && styles["block"], className)}
      onKeyDown={onKeyDown}
    >
      {options.map((o, i) => {
        const checked = o.value === value;
        return (
          // biome-ignore lint/a11y/useSemanticElements: button radios give the segment styling and roving focus
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={i === focusable ? 0 : -1}
            disabled={o.disabled}
            className={cx(styles["segment"], checked && styles["segmentOn"])}
            onClick={() => select(i)}
          >
            {o.icon ? <Icon name={o.icon} size={18} /> : null}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
