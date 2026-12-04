import { apiRoutes } from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import { apiRequest } from "../api/client.js";
import { useServerEvents } from "../api/events.js";
import { authStateQuery } from "../api/queries.js";
import styles from "./Shell.module.css";

/** Signed-in layout: header with navigation, the page, and one SSE connection for the app. */
export function Shell() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const auth = useQuery(authStateQuery());
  useServerEvents(auth.data?.authenticated ?? false);

  const logout = useMutation({
    mutationFn: () => apiRequest(apiRoutes.auth.logout),
    onSettled: async () => {
      client.clear();
      await navigate({ to: "/login" });
    },
  });

  return (
    <div className={styles["shell"]}>
      <header className={styles["header"]}>
        <Link to="/" className={styles["brand"]}>
          DoggoDash
        </Link>
        <nav className={styles["nav"]} aria-label="Main">
          <Link
            to="/"
            activeOptions={{ exact: true }}
            activeProps={{ className: styles["active"] }}
          >
            Live
          </Link>
          <Link to="/events" activeProps={{ className: styles["active"] }}>
            Events
          </Link>
          <Link to="/stats" activeProps={{ className: styles["active"] }}>
            Stats
          </Link>
          <span className={styles["group"]}>
            <Link to="/dogs" activeProps={{ className: styles["active"] }}>
              Dogs
            </Link>
            <Link
              to="/identity/label"
              className={styles["sub"]}
              activeProps={{ className: `${styles["sub"]} ${styles["active"]}` }}
            >
              Label crops
            </Link>
            <Link
              to="/identity/review"
              className={styles["sub"]}
              activeProps={{ className: `${styles["sub"]} ${styles["active"]}` }}
            >
              Review &amp; evaluate
            </Link>
          </span>
          <Link to="/audio/label" activeProps={{ className: styles["active"] }}>
            Label barks
          </Link>
          <Link to="/storage" activeProps={{ className: styles["active"] }}>
            Storage
          </Link>
          <Link to="/health" activeProps={{ className: styles["active"] }}>
            Health
          </Link>
          <Link to="/settings" activeProps={{ className: styles["active"] }}>
            Settings
          </Link>
        </nav>
        <div className={styles["user"]}>
          {auth.data?.user && <span>{auth.data.user.username}</span>}
          <button type="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
            Log out
          </button>
        </div>
      </header>
      <main className={styles["main"]}>
        <Outlet />
      </main>
    </div>
  );
}
