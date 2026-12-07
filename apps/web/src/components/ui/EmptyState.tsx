import type { ReactNode } from "react";
import { cx } from "./Button.js";
import { Icon, type IconName } from "./icons.js";
import styles from "./ui.module.css";

export interface EmptyStateProps {
  icon?: IconName;
  title: ReactNode;
  body?: ReactNode;
  /** Optional call to action (a Button or Link). */
  action?: ReactNode;
  className?: string | undefined;
}

export function EmptyState({ icon, title, body, action, className }: EmptyStateProps) {
  return (
    <div className={cx(styles["empty"], className)}>
      {icon ? (
        <span className={styles["emptyIcon"]}>
          <Icon name={icon} size={32} />
        </span>
      ) : null}
      <p className={styles["emptyTitle"]}>{title}</p>
      {body ? <div className={styles["emptyBody"]}>{body}</div> : null}
      {action ? <div className={styles["emptyAction"]}>{action}</div> : null}
    </div>
  );
}
