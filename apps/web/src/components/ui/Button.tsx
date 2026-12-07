import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icon, type IconName } from "./icons.js";
import styles from "./ui.module.css";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "md" | "lg";

type NativeButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  type?: "button" | "submit" | "reset";
};

export interface ButtonProps extends NativeButtonProps {
  /** Default "secondary". */
  variant?: ButtonVariant;
  /** "md" is 44px tall (default), "lg" 56px (queue actions). */
  size?: ButtonSize;
  /** Full width. */
  block?: boolean;
  /** Leading icon. */
  icon?: IconName;
  children?: ReactNode;
}

export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(" ");
}

export function Button({
  variant = "secondary",
  size = "md",
  block = false,
  icon,
  type = "button",
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        styles["btn"],
        styles[variant],
        size === "lg" && styles["lg"],
        block && styles["block"],
        className,
      )}
      {...rest}
    >
      {icon ? <Icon name={icon} size={size === "lg" ? 22 : 18} /> : null}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<NativeButtonProps, "aria-label" | "aria-pressed"> {
  icon: IconName;
  /** Required accessible name (aria-label). */
  label: string;
  /** Toggle state; sets aria-pressed when given. */
  pressed?: boolean;
  /** Default "ghost". */
  variant?: ButtonVariant;
  /** "md" 44px square (default), "lg" 56px. */
  size?: ButtonSize;
}

export function IconButton({
  icon,
  label,
  pressed,
  variant = "ghost",
  size = "md",
  type = "button",
  className,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      className={cx(
        styles["btn"],
        styles["iconBtn"],
        styles[variant],
        size === "lg" && styles["lg"],
        className,
      )}
      {...rest}
    >
      <Icon name={icon} size={size === "lg" ? 26 : 22} />
    </button>
  );
}
