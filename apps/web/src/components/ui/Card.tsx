import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./Button.js";
import styles from "./ui.module.css";

export interface CardProps extends HTMLAttributes<HTMLElement> {
  /** Element to render (default "section"). */
  as?: "section" | "article" | "li" | "div";
  /** Hover and pressed feedback, for cards that are (or wrap) a link or button. */
  interactive?: boolean;
  /** Drop the inner padding (media cards). */
  flush?: boolean;
  children?: ReactNode;
}

export function Card({
  as: Tag = "section",
  interactive = false,
  flush = false,
  className,
  children,
  ...rest
}: CardProps) {
  return (
    <Tag
      className={cx(
        styles["card"],
        interactive && styles["interactive"],
        flush && styles["flush"],
        className,
      )}
      {...rest}
    >
      {children}
    </Tag>
  );
}

export interface CardHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Trailing control (link, button). */
  action?: ReactNode;
  /** Heading level (default "h2"). */
  as?: "h2" | "h3";
  /** id for the heading, so the card can be aria-labelledby it. */
  id?: string | undefined;
  className?: string | undefined;
}

export function CardHeader({
  title,
  subtitle,
  action,
  as: Heading = "h2",
  id,
  className,
}: CardHeaderProps) {
  return (
    <header className={cx(styles["cardHeader"], className)}>
      <div className={styles["cardTitles"]}>
        <Heading className={styles["cardTitle"]} id={id}>
          {title}
        </Heading>
        {subtitle ? <p className={styles["cardSubtitle"]}>{subtitle}</p> : null}
      </div>
      {action ? <div className={styles["cardAction"]}>{action}</div> : null}
    </header>
  );
}
