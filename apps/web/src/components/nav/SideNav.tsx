import { Link } from "@tanstack/react-router";
import { Icon } from "../ui/index.js";
import { badgeFor, type NavBadges } from "./BottomTabs.js";
import styles from "./Nav.module.css";
import { groupedItems, NAV_ITEMS, type NavPath } from "./nav-items.js";

/** A parent destination (/, /dogs, /barks) is only active on its own path, not its children's. */
const exactMatch = (to: NavPath) =>
  to === "/" || NAV_ITEMS.some((item) => item.to.startsWith(`${to}/`));

/**
 * Desktop side navigation (>= 1024 px): every destination grouped. 240 px wide, icons only
 * (labels visually hidden, still the link names) between 1024 and 1279 px.
 */
export function SideNav({ badges }: { badges: NavBadges }) {
  return (
    <nav className={styles["side"]} aria-label="Main">
      {groupedItems().map(({ group, items }) => (
        <div key={group} className={styles["sideGroup"]}>
          <h2 className={styles["sideHeading"]}>{group}</h2>
          <ul className={styles["sideList"]}>
            {items.map((item) => {
              const badge = badgeFor(badges, item.badge);
              return (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    title={item.label}
                    className={styles["sideLink"]}
                    activeOptions={{ exact: exactMatch(item.to) }}
                    activeProps={{ className: `${styles["sideLink"]} ${styles["active"]}` }}
                  >
                    <Icon name={item.icon} size={20} />
                    <span className={styles["sideLabel"]}>{item.label}</span>
                    {badge && (
                      <span className={styles["badge"]}>
                        <span className="visually-hidden">, </span>
                        {badge}
                        <span className="visually-hidden"> waiting</span>
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
