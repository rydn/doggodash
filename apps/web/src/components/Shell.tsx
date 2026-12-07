import { apiRoutes } from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { apiRequest } from "../api/client.js";
import { useServerEvents, useSseStatus } from "../api/events.js";
import { authStateQuery } from "../api/queries.js";
import { analyticsStatusQuery } from "../pages/health/AnalyticsCard.js";
import { BottomTabs } from "./nav/BottomTabs.js";
import { MoreSheet } from "./nav/MoreSheet.js";
import { pageTitle, queueBadge } from "./nav/nav-items.js";
import { barkQueueCountQuery, dogQueueCountQuery } from "./nav/queue-counts.js";
import { SideNav } from "./nav/SideNav.js";
import styles from "./Shell.module.css";
import { Button, Chip, IconButton, ToastHost } from "./ui/index.js";

/** Polling while the event stream is down; nothing while it is up (SSE invalidates). */
export const OFFLINE_REFETCH_MS = 60_000;

/**
 * Signed-in layout (docs/ui-design.md section 2): app bar, bottom tabs on phones or the side
 * navigation on desktop, the page, the toasts, and one SSE connection for the app.
 */
export function Shell() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const auth = useQuery(authStateQuery());
  const authenticated = auth.data?.authenticated ?? false;
  useServerEvents(authenticated);
  const sse = useSseStatus();
  const fallback = sse === "open" ? false : OFFLINE_REFETCH_MS;
  const [moreOpen, setMoreOpen] = useState(false);

  const status = useQuery({
    ...analyticsStatusQuery(),
    enabled: authenticated,
    refetchInterval: fallback,
  });
  const dogQueue = useQuery({
    ...dogQueueCountQuery(),
    enabled: authenticated,
    refetchInterval: fallback,
  });
  const barkQueue = useQuery({
    ...barkQueueCountQuery(),
    enabled: authenticated,
    refetchInterval: fallback,
  });
  const badges = {
    dogs: dogQueue.data ? queueBadge(dogQueue.data.count, dogQueue.data.hasMore) : null,
    barks: barkQueue.data ? queueBadge(barkQueue.data.count, barkQueue.data.hasMore) : null,
  };
  const barking = status.data?.cameras.some((c) => c.audio?.openEpisodeId != null) ?? false;

  const logout = useMutation({
    mutationFn: () => apiRequest(apiRoutes.auth.logout),
    onSettled: async () => {
      setMoreOpen(false);
      client.clear();
      await navigate({ to: "/login" });
    },
  });
  const username = auth.data?.user?.username;

  return (
    <div className={styles["shell"]}>
      <header className={styles["appbar"]}>
        <Link to="/" className={styles["brand"]}>
          DoggoDash
        </Link>
        <span className={styles["title"]} aria-hidden>
          {pageTitle(pathname)}
        </span>
        <div className={styles["status"]}>
          {sse === "closed" && (
            <Chip tone="neutral" title="Live updates are off; refreshing every minute">
              Offline
            </Chip>
          )}
          {barking && (
            <Link
              to="/events"
              search={{ tab: "barks" }}
              className={styles["barking"]}
              aria-label="Barking now: open barks"
            >
              <Chip tone="danger" icon="wave">
                Barking now
              </Chip>
            </Link>
          )}
        </div>
        <div className={styles["user"]}>
          {username && <span>{username}</span>}
          <Button variant="ghost" onClick={() => logout.mutate()} disabled={logout.isPending}>
            Log out
          </Button>
        </div>
        <IconButton
          icon="more"
          label="More"
          className={styles["more"]}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen(true)}
        />
      </header>
      <div className={styles["body"]}>
        <SideNav badges={badges} />
        <main className={styles["main"]}>
          <Outlet />
        </main>
      </div>
      <BottomTabs badges={badges} />
      <MoreSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        username={username}
        onLogout={() => logout.mutate()}
        loggingOut={logout.isPending}
      />
      <ToastHost />
    </div>
  );
}
