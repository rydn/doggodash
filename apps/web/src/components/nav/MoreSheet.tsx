import { Link } from "@tanstack/react-router";
import { Button, Icon, Sheet } from "../ui/index.js";
import styles from "./Nav.module.css";
import { moreItems } from "./nav-items.js";

export interface MoreSheetProps {
  open: boolean;
  onClose: () => void;
  username?: string | undefined;
  onLogout: () => void;
  loggingOut?: boolean;
}

/** Phone "More" sheet: the destinations without a tab, the signed-in user and Log out. */
export function MoreSheet({ open, onClose, username, onLogout, loggingOut }: MoreSheetProps) {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="More"
      placement="bottom"
      footer={
        <div className={styles["moreFooter"]}>
          {username && (
            <span className={styles["moreUser"]}>
              <Icon name="person" size={20} />
              {username}
            </span>
          )}
          <Button onClick={onLogout} disabled={loggingOut}>
            Log out
          </Button>
        </div>
      }
    >
      <nav aria-label="More">
        <ul className={styles["moreList"]}>
          {moreItems().map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                className={styles["moreLink"]}
                activeProps={{ className: `${styles["moreLink"]} ${styles["active"]}` }}
                onClick={onClose}
              >
                <Icon name={item.icon} />
                <span className={styles["moreLabel"]}>{item.label}</span>
                <span className={styles["moreChevron"]}>
                  <Icon name="chevron-right" size={18} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </Sheet>
  );
}
