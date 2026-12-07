// The live activity feed (docs/ui-design.md 3.1): filter chips, rows grouped by time, new rows
// pulse for a few seconds. The data comes from the home page's queries (kept live by SSE).
import type {
  BarkEpisodeSummary,
  Dog,
  IdentitySpan,
  Notification,
  TrackSummary,
} from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { isTrackCaptionBlind } from "../../components/captions/caption-math.js";
import {
  Card,
  CardHeader,
  cx,
  EmptyState,
  type FilterChipOption,
  FilterChips,
  Skeleton,
} from "../../components/ui/index.js";
import { labelSpansQuery } from "../audio-label/queries.js";
import { FeedRow } from "./FeedRow.js";
import {
  buildFeed,
  type FeedFilter,
  feedTitle,
  groupByTime,
  identityChip,
  isBlindBark,
  newKeys,
  visibleIdentity,
} from "./feed-math.js";
import styles from "./Home.module.css";

/** How long a new row keeps its accent edge. */
export const NEW_ROW_MS = 3_000;

const FILTER_OPTIONS: FilterChipOption<FeedFilter>[] = [
  { value: "all", label: "All" },
  { value: "dogs", label: "Dogs", icon: "paw" },
  { value: "people", label: "People", icon: "person" },
  { value: "animals", label: "Animals", icon: "cat" },
  { value: "barks", label: "Barks", icon: "wave" },
  { value: "alerts", label: "Alerts", icon: "bell" },
];

const EMPTY_TEXT: Readonly<Record<FeedFilter, string>> = {
  all: "Nothing happened in the last 24 hours",
  dogs: "No dogs seen in the last 24 hours",
  people: "No people seen in the last 24 hours",
  animals: "No other animals seen in the last 24 hours",
  barks: "No barking in the last 24 hours",
  alerts: "No recent alerts",
};

export interface LiveFeedProps {
  tracks: readonly TrackSummary[] | undefined;
  episodes: readonly BarkEpisodeSummary[] | undefined;
  notifications: readonly Notification[] | undefined;
  loading: boolean;
  /** Something failed to load (the rest is still shown). */
  error?: string | null | undefined;
  filter: FeedFilter;
  onFilterChange: (filter: FeedFilter) => void;
  cameraName: (cameraId: string) => string;
  dogs: readonly Dog[];
  /** Identity spans (held-out ones hide guesses); undefined while loading. */
  spans: readonly IdentitySpan[] | undefined;
  nowMs: number;
}

/** Keys that appeared since the last data change, cleared after NEW_ROW_MS. */
function useFreshKeys(keys: readonly string[], ready: boolean): ReadonlySet<string> {
  const prev = useRef<Set<string> | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!ready) return;
    const added = newKeys(
      prev.current,
      keys.map((key) => ({ key })),
    );
    prev.current = new Set(keys);
    if (added.size === 0) return;
    setFresh((cur) => new Set([...cur, ...added]));
    timers.current.push(
      setTimeout(() => {
        setFresh((cur) => new Set([...cur].filter((key) => !added.has(key))));
      }, NEW_ROW_MS),
    );
  }, [keys, ready]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return fresh;
}

export function LiveFeed({
  tracks,
  episodes,
  notifications,
  loading,
  error,
  filter,
  onFilterChange,
  cameraName,
  dogs,
  spans,
  nowMs,
}: LiveFeedProps) {
  const all = useMemo(
    () => buildFeed(tracks, episodes, notifications, "all"),
    [tracks, episodes, notifications],
  );
  const allKeys = useMemo(() => all.map((item) => item.key), [all]);
  // Audio label spans: bark episodes in a held-out one stay blind (blind while not loaded).
  const labelSpans = useQuery(labelSpansQuery());
  const audioSpans = labelSpans.isSuccess ? labelSpans.data : undefined;
  const fresh = useFreshKeys(allKeys, !loading);
  const groups = useMemo(() => {
    const shown = filter === "all" ? all : buildFeed(tracks, episodes, notifications, filter);
    return groupByTime(shown, nowMs);
  }, [all, filter, tracks, episodes, notifications, nowMs]);

  return (
    <Card className={styles["feed"]} aria-labelledby="home-feed-title">
      <CardHeader
        id="home-feed-title"
        title="Live activity"
        action={
          <Link to="/events" className={styles["headerLink"]}>
            See all
          </Link>
        }
      />
      <FilterChips<FeedFilter>
        options={FILTER_OPTIONS}
        label="Show"
        value={filter}
        required
        onChange={(value) => onFilterChange(value ?? "all")}
        className={cx(styles["feedChips"])}
      />
      {error && (
        <p className={styles["error"]} role="alert">
          {error}
        </p>
      )}
      {loading ? (
        <ul className={styles["rows"]} aria-busy="true" aria-label="Loading events">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className={styles["skeletonRow"]}>
              <Skeleton variant="block" width={64} height={64} />
              <Skeleton lines={2} />
            </li>
          ))}
        </ul>
      ) : groups.length === 0 ? (
        <EmptyState icon="list" title={EMPTY_TEXT[filter]} />
      ) : (
        groups.map((group) => (
          <section key={group.label} className={styles["group"]} aria-label={group.label}>
            <h3 className={styles["groupLabel"]}>{group.label}</h3>
            <ul className={styles["rows"]}>
              {group.items.map((item) => {
                const identity = item.kind === "track" ? visibleIdentity(item.track, spans) : null;
                return (
                  <FeedRow
                    key={item.key}
                    item={item}
                    title={feedTitle(item, cameraName, dogs, spans, audioSpans)}
                    chip={identity ? identityChip(identity, dogs) : null}
                    blind={isBlindBark(item, audioSpans)}
                    captionBlind={
                      item.kind === "track"
                        ? isTrackCaptionBlind(item.track, spans)
                        : isBlindBark(item, audioSpans)
                    }
                    isNew={fresh.has(item.key)}
                  />
                );
              })}
            </ul>
          </section>
        ))
      )}
      <footer className={styles["feedFooter"]}>
        <Link to="/events" className={styles["headerLink"]}>
          See all events
        </Link>
      </footer>
    </Card>
  );
}
