// Events: tracks the analyser stored, newest first, with filters (camera, class, days, zone,
// minimum length), thumbnails, infinite scroll, a detail drawer and "play" into the timeline.
import {
  type CameraSummary,
  DETECTION_CLASSES,
  TRACK_PLAY_PREROLL_MS,
  type TrackSummary,
} from "@doggodash/shared/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { formatDuration } from "../storage/format.js";
import { localDayKey } from "../timeline/timeline-math.js";
import { EventDrawer } from "./EventDrawer.js";
import styles from "./Events.module.css";
import {
  type EventsSearch,
  type EventsSearchPatch,
  MIN_DURATION_OPTIONS,
  minDurationLabel,
  patchEventsSearch,
  trackFilterQuery,
  zoneOptions,
} from "./filters.js";
import { CLASS_COLORS, CLASS_LABELS, formatEventTime, trackDurationMs } from "./labels.js";
import { tracksQuery, zonesQuery } from "./queries.js";

export interface EventsPageProps {
  search: EventsSearch;
  onSearchChange(next: EventsSearch): void;
}

/** Newest first; repeated rows (a page boundary moving during a refetch) are dropped. */
export function flattenPages(
  pages: readonly { tracks: readonly TrackSummary[] }[],
): TrackSummary[] {
  const seen = new Set<number>();
  const out: TrackSummary[] = [];
  for (const page of pages) {
    for (const t of page.tracks) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
  }
  return out;
}

function byOrder(a: CameraSummary, b: CameraSummary): number {
  return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
}

export function EventsPage({ search, onSearchChange }: EventsPageProps) {
  const cameras = useQuery(camerasQuery());
  const filter = trackFilterQuery(search);
  const tracks = useInfiniteQuery({
    ...tracksQuery(filter.ok ? filter.query : {}),
    enabled: filter.ok,
  });
  const zones = useQuery({
    ...zonesQuery(search.camera ?? ""),
    enabled: search.camera !== undefined,
  });

  const set = (patch: EventsSearchPatch) => onSearchChange(patchEventsSearch(search, patch));
  const cameraList = useMemo(() => [...(cameras.data ?? [])].sort(byOrder), [cameras.data]);
  const cameraName = useCallback(
    (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id,
    [cameras.data],
  );
  const list = useMemo(() => flattenPages(tracks.data?.pages ?? []), [tracks.data]);
  const zoneChoices = zoneOptions(zones.data ?? []);
  const minDurations: number[] = [...MIN_DURATION_OPTIONS];
  if (search.minDuration !== undefined && !minDurations.includes(search.minDuration)) {
    minDurations.push(search.minDuration);
  }
  const today = localDayKey(Date.now());
  const filtered = Object.keys(search).some((k) => k !== "track");

  // Infinite scroll: load the next page when the end of the list comes near.
  const sentinel = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = tracks;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: "400px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const closeDrawer = useCallback(
    () => onSearchChange(patchEventsSearch(search, { track: undefined })),
    [onSearchChange, search],
  );

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Events</h1>
        {tracks.isSuccess && (
          <span className={styles["muted"]}>
            {list.length}
            {hasNextPage ? "+" : ""} event{list.length === 1 ? "" : "s"}
          </span>
        )}
      </header>

      <section className={styles["filters"]} aria-label="Event filters">
        <label>
          Camera
          <select
            value={search.camera ?? ""}
            onChange={(e) => set({ camera: e.target.value || undefined })}
          >
            <option value="">All cameras</option>
            {cameraList.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
            {search.camera !== undefined && !cameraList.some((c) => c.id === search.camera) && (
              <option value={search.camera}>{search.camera}</option>
            )}
          </select>
        </label>
        <label>
          Class
          <select
            value={search.class ?? ""}
            onChange={(e) =>
              set({
                class: DETECTION_CLASSES.find((c) => c === e.target.value),
              })
            }
          >
            <option value="">Any class</option>
            {DETECTION_CLASSES.map((c) => (
              <option key={c} value={c}>
                {CLASS_LABELS[c]}
              </option>
            ))}
          </select>
        </label>
        <label>
          From
          <input
            type="date"
            value={search.from ?? ""}
            max={today}
            onChange={(e) => set({ from: e.target.value || undefined })}
          />
        </label>
        <label>
          To
          <input
            type="date"
            value={search.to ?? ""}
            max={today}
            onChange={(e) => set({ to: e.target.value || undefined })}
          />
        </label>
        <label>
          Zone
          <select
            value={search.zone ?? ""}
            disabled={search.camera === undefined}
            onChange={(e) => set({ zone: e.target.value ? Number(e.target.value) : undefined })}
          >
            <option value="">
              {search.camera === undefined ? "Pick a camera first" : "Any zone"}
            </option>
            {zoneChoices.map((z) => (
              <option key={z.id} value={z.id}>
                {z.label}
              </option>
            ))}
            {search.zone !== undefined && !zoneChoices.some((z) => z.id === search.zone) && (
              <option value={search.zone}>Zone #{search.zone}</option>
            )}
          </select>
        </label>
        <label>
          Length
          <select
            value={search.minDuration ?? 0}
            onChange={(e) => set({ minDuration: Number(e.target.value) || undefined })}
          >
            {minDurations.map((s) => (
              <option key={s} value={s}>
                {minDurationLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => onSearchChange({})} disabled={!filtered}>
          Clear filters
        </button>
      </section>

      {!filter.ok && <p className={styles["muted"]}>{filter.reason}</p>}
      {filter.ok && tracks.isPending && <p className={styles["muted"]}>Loading events…</p>}
      {tracks.isError && !tracks.isFetchNextPageError && (
        <p role="alert" className={styles["error"]}>
          Could not load events: {errorMessage(tracks.error)}
        </p>
      )}
      {filter.ok && tracks.isSuccess && list.length === 0 && (
        <p className={styles["muted"]}>
          {filtered
            ? "No events match these filters."
            : "No events yet. They appear here when the analyser sees a dog, cat, person or bird."}
        </p>
      )}

      {list.length > 0 && (
        <ul className={styles["grid"]} aria-label="Events">
          {list.map((t) => (
            <EventCard
              key={t.id}
              track={t}
              cameraName={cameraName(t.cameraId)}
              selected={search.track === t.id}
              onOpen={() => set({ track: t.id })}
            />
          ))}
        </ul>
      )}

      <div ref={sentinel} className={styles["more"]}>
        {hasNextPage && (
          <button type="button" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
            {isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        )}
        {tracks.isFetchNextPageError && (
          <p role="alert" className={styles["error"]}>
            {errorMessage(tracks.error)}
          </p>
        )}
      </div>

      {search.track !== undefined && (
        <EventDrawer
          key={search.track}
          trackId={search.track}
          cameraName={cameraName}
          onClose={closeDrawer}
        />
      )}
    </div>
  );
}

function EventCard({
  track,
  cameraName,
  selected,
  onOpen,
}: {
  track: TrackSummary;
  cameraName: string;
  selected: boolean;
  onOpen(): void;
}) {
  const label = `${CLASS_LABELS[track.class]}, ${cameraName}, ${formatEventTime(track.startMs)}`;
  return (
    <li className={styles["card"]} aria-current={selected ? "true" : undefined}>
      <button
        type="button"
        className={styles["thumbButton"]}
        onClick={onOpen}
        aria-label={`Details: ${label}`}
      >
        {track.thumbnailUrl ? (
          <img className={styles["thumb"]} src={track.thumbnailUrl} alt="" loading="lazy" />
        ) : (
          <span className={styles["noThumb"]}>
            {track.thumbState === "pending" ? "Thumbnail pending" : "No thumbnail"}
          </span>
        )}
      </button>
      <div className={styles["meta"]}>
        <span className={styles["chip"]}>
          <i className={styles["dot"]} style={{ background: CLASS_COLORS[track.class] }} />
          {CLASS_LABELS[track.class]}
        </span>
        <span>{cameraName}</span>
      </div>
      <div className={styles["meta"]}>
        <time dateTime={new Date(track.startMs).toISOString()}>
          {formatEventTime(track.startMs)}
        </time>
        <span className={styles["muted"]}>
          {track.endMs === null ? "ongoing" : formatDuration(trackDurationMs(track))}
        </span>
      </div>
      <Link
        to="/timeline/$cameraId"
        params={{ cameraId: track.cameraId }}
        search={{ t: track.startMs - TRACK_PLAY_PREROLL_MS }}
        aria-label={`Play: ${label}`}
      >
        Play
      </Link>
    </li>
  );
}
