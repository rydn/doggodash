import { Link } from "@tanstack/react-router";
import { Icon } from "../ui/index.js";
import styles from "./Nav.module.css";
import { type NavBadge, tabItems } from "./nav-items.js";

export interface NavBadges {
  readonly dogs?: string | null;
  readonly barks?: string | null;
}

export function badgeFor(badges: NavBadges, badge: NavBadge | undefined): string | null {
  return badge ? (badges[badge] ?? null) : null;
}

/** Phone bottom tab bar (< 1024 px): Home, Live, Events, Dogs, Barks. */
export function BottomTabs({ badges }: { badges: NavBadges }) {
  return (
    <nav className={styles["tabs"]} aria-label="Tabs">
      {tabItems().map((item) => {
        const badge = badgeFor(badges, item.badge);
        return (
          <Link
            key={item.to}
            to={item.to}
            className={styles["tab"]}
            activeOptions={{ exact: item.to === "/" }}
            activeProps={{ className: `${styles["tab"]} ${styles["active"]}` }}
          >
            <Icon name={item.icon} />
            <span className={styles["tabLabel"]}>{item.label}</span>
            {badge && (
              <span className={styles["badge"]}>
                <span className="visually-hidden">, </span>
                {badge}
                <span className="visually-hidden"> waiting</span>
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
