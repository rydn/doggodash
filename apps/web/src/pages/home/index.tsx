// Home dashboard (/, docs/ui-design.md 3): the "now" strip, the cameras, the daily digest
// cards, today at a glance, the live activity feed and quick actions. The feed stays live
// through the app's one SSE connection (its queries sit under the keys api/events.ts
// invalidates); while SSE is down the feed queries poll every minute.

import { STATS_DOG_KEYS } from "@doggodash/shared/api";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery } from "../../api/dogs.js";
import { useSseStatus } from "../../api/events.js";
import { camerasQuery } from "../../api/queries.js";
import { OFFLINE_REFETCH_MS } from "../../components/Shell.js";
import { Chip, RelativeTime, useNow } from "../../components/ui/index.js";
import { analyticsStatusQuery } from "../health/AnalyticsCard.js";
import { notificationsQuery } from "../health/index.js";
import { spansQuery } from "../identity-review/queries.js";
import { statsDaysQuery, statsOverviewQuery } from "../stats/queries.js";
import { CameraStrip } from "./CameraStrip.js";
import { DigestCards } from "./DigestCards.js";
import { buildFeed, feedFromMs, greeting } from "./feed-math.js";
import styles from "./Home.module.css";
import type { HomeSearch } from "./home-search.js";
import { LiveFeed } from "./LiveFeed.js";
import { QuickActions } from "./QuickActions.js";
import { FEED_ALERTS, feedEpisodesQuery, feedTracksQuery } from "./queries.js";
import { TodayCards } from "./TodayCards.js";

const FEED_FROM_TICK_MS = 5 * 60_000;

export interface HomePageProps {
  search: HomeSearch;
  onSearchChange: (next: HomeSearch) => void;
}

export function HomePage({ search, onSearchChange }: HomePageProps) {
  const sse = useSseStatus();
  const fallback = sse === "open" ? false : OFFLINE_REFETCH_MS;
  const nowMs = useNow(30_000);
  // The 24 h window rolls forward every 5 minutes; between ticks the keys stay stable (SSE
  // refetches them in place) and the previous page stays on screen while a new window loads.
  const fromMs = feedFromMs(useNow(FEED_FROM_TICK_MS));

  const cameras = useQuery(camerasQuery());
  const dogs = useQuery(dogsQuery());
  const spans = useQuery(spansQuery());
  const status = useQuery(analyticsStatusQuery());
  const tracks = useQuery({
    ...feedTracksQuery(fromMs, fallback),
    placeholderData: keepPreviousData,
  });
  const episodes = useQuery({
    ...feedEpisodesQuery(fromMs, fallback),
    placeholderData: keepPreviousData,
  });
  const alerts = useQuery({ ...notificationsQuery(), refetchInterval: fallback });
  const overview = useQuery(statsOverviewQuery(undefined));
  const day = overview.data?.day;
  const household = useQuery({
    ...statsDaysQuery({ from: day ?? "", to: day ?? "", dogKey: STATS_DOG_KEYS.household }),
    enabled: day !== undefined,
  });

  const cameraList = cameras.data;
  const dogList = dogs.data?.dogs ?? [];
  const cameraName = useMemo(() => {
    const names = new Map((cameraList ?? []).map((c) => [c.id, c.name]));
    return (id: string) => names.get(id) ?? id;
  }, [cameraList]);
  const notifications = useMemo(
    () =>
      alerts.data
        ?.slice()
        .sort((a, b) => b.tsMs - a.tsMs)
        .slice(0, FEED_ALERTS),
    [alerts.data],
  );

  const online = cameraList?.filter((c) => c.enabled && c.status.state === "online").length;
  const enabled = cameraList?.filter((c) => c.enabled).length;
  const barking = status.data?.cameras.some((c) => c.audio?.openEpisodeId != null) ?? false;
  const lastEvent = buildFeed(tracks.data?.tracks, episodes.data?.items, undefined)[0];
  const feedError = tracks.error ?? episodes.error ?? alerts.error;

  return (
    <div className={styles["page"]}>
      <section className={styles["now"]} aria-label="Now">
        <h1 className={styles["greeting"]}>{greeting(nowMs)}</h1>
        <div className={styles["nowChips"]}>
          {barking && (
            <Link to="/events" search={{ tab: "barks" }} className={styles["chipLink"]}>
              <Chip tone="danger" icon="wave">
                Barking now
              </Chip>
            </Link>
          )}
          {enabled !== undefined && (
            <Chip tone={online === enabled ? "ok" : "warn"} icon="camera">
              <span className="num">
                {online}/{enabled}
              </span>{" "}
              cameras online
            </Chip>
          )}
          {lastEvent && (
            <Chip icon="clock">
              Last event <RelativeTime at={lastEvent.atMs} />
            </Chip>
          )}
          {sse === "closed" && (
            <Chip tone="neutral" title="Live updates are off; the feed refreshes every minute">
              Offline, refreshing every minute
            </Chip>
          )}
        </div>
      </section>
      <CameraStrip cameras={cameraList} loading={cameras.isPending} />
      <div className={styles["main"]}>
        <div className={styles["feedCol"]}>
          <LiveFeed
            tracks={tracks.data?.tracks}
            episodes={episodes.data?.items}
            notifications={notifications}
            loading={tracks.isPending || episodes.isPending}
            error={feedError ? errorMessage(feedError) : null}
            filter={search.feed ?? "all"}
            onFilterChange={(feed) => onSearchChange(feed === "all" ? {} : { feed })}
            cameraName={cameraName}
            dogs={dogList}
            spans={spans.data}
            nowMs={nowMs}
          />
        </div>
        <div className={styles["sideCol"]}>
          <div className={styles["todaySlot"]}>
            <DigestCards dogs={dogList} />
            <TodayCards
              overview={overview.data}
              household={household.data?.[0]}
              dogs={dogList}
              loading={overview.isPending}
              error={overview.error ? errorMessage(overview.error) : null}
              nowMs={nowMs}
            />
          </div>
          <div className={styles["actionsSlot"]}>
            <QuickActions cameras={cameraList} />
          </div>
        </div>
      </div>
    </div>
  );
}
