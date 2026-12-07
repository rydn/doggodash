import type { CSSProperties } from "react";
import { cx } from "./Button.js";
import styles from "./ui.module.css";

export interface SkeletonProps {
  /** "line" (text row, default), "block" (fixed height box), "tile" (media, keeps aspect ratio). */
  variant?: "line" | "block" | "tile";
  /** CSS width (default 100%). */
  width?: number | string;
  /** CSS height for "block" (default 80px). */
  height?: number | string;
  /** Aspect ratio for "tile" (default "16 / 9"). */
  aspectRatio?: string | undefined;
  /** Number of stacked lines for "line" (default 1). */
  lines?: number;
  className?: string | undefined;
}

/** Loading placeholder; hidden from assistive tech (the caller announces loading). */
export function Skeleton({
  variant = "line",
  width,
  height,
  aspectRatio = "16 / 9",
  lines = 1,
  className,
}: SkeletonProps) {
  const style: CSSProperties = {};
  if (width !== undefined) style.width = width;
  if (variant === "block") style.height = height ?? 80;
  if (variant === "tile") style.aspectRatio = aspectRatio;

  if (variant === "line" && lines > 1) {
    return (
      <div className={cx(styles["skeletonLines"], className)} aria-hidden data-skeleton="">
        {Array.from({ length: lines }, (_, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
            key={i}
            className={cx(styles["skeleton"], styles["skeletonLine"])}
            style={i === lines - 1 ? { ...style, width: "60%" } : style}
          />
        ))}
      </div>
    );
  }
  return (
    <span
      aria-hidden
      data-skeleton=""
      className={cx(styles["skeleton"], styles[`skeleton-${variant}`], className)}
      style={style}
    />
  );
}
