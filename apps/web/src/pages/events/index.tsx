// Events: three views kept in the URL (?tab=barks, ?tab=captions) behind a segmented control. Tracks: what the
// analyser saw, newest first, with quick class chips and filters (camera, class, days, zone,
// minimum length; a bottom sheet on phones), feed-style cards, infinite scroll, a detail sheet and
// "play" into the timeline. Barks: the bark episodes (barks/BarkList.tsx). Captions: search over
// the VLM's captions (CaptionsTab.tsx); it never narrows the other two tabs.
import {
  type CameraSummary,
  DETECTION_CLASSES,
  type Dog,
  TRACK_PLAY_PREROLL_MS,
  type TrackSummary,
} from "@doggodash/shared/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { FilterChips, Icon, SegmentedControl } from "../../components/ui/index.js";
import { dogsQuery } from "../identity-review/queries.js";
import { formatDuration } from "../storage/format.js";
import { BarkList } from "./barks/BarkList.js";
import { CaptionsTab } from "./CaptionsTab.js";
import { EventDrawer } from "./EventDrawer.js";
import styles from "./Events.module.css";
import {
  clearedEventsSearch,
  type EventsSearch,
  type EventsSearchPatch,
  type EventsTab,
  eventsTab,
  filterCount,
  isFiltered,
  MIN_DURATION_OPTIONS,
  minDurationLabel,
  patchEventsSearch,
  switchEventsTab,
  trackFilterQuery,
  zoneOptions,
} from "./filters.js";
import { IdentityChip } from "./IdentityBlock.js";
import { CLASS_COLORS, CLASS_LABELS, formatEventTime, trackDurationMs } from "./labels.js";
import { CameraDayFilters, FilterPanel, LoadMore } from "./list-parts.js";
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
  const cameraList = useMemo(() => [...(cameras.data ?? [])].sort(byOrder), [cameras.data]);
  const cameraName = useCallback(
    (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id,
    [cameras.data],
  );
  const tab = eventsTab(search);

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Events</h1>
        <SegmentedControl<EventsTab>
          label="Event kinds"
          options={TAB_OPTIONS}
          value={tab}
          onChange={(t) => onSearchChange(switchEventsTab(search, t))}
          className={styles["kinds"]}
        />
      </header>
      <div className={styles["page"]}>
        {tab === "captions" ? (
          <CaptionsTab
            search={search}
            onSearchChange={onSearchChange}
            cameras={cameraList}
            cameraName={cameraName}
          />
        ) : tab === "barks" ? (
          <BarkList
            search={search}
            onSearchChange={onSearchChange}
            cameras={cameraList}
            cameraName={cameraName}
          />
        ) : (
          <TrackEvents
            search={search}
            onSearchChange={onSearchChange}
            cameras={cameraList}
            cameraName={cameraName}
          />
        )}
      </div>
    </div>
  );
}

const TAB_OPTIONS = [
  { value: "tracks", label: "Tracks", icon: "video" },
  { value: "barks", label: "Barks", icon: "wave" },
  { value: "captions", label: "Captions", icon: "list" },
] as const;

const CLASS_CHIPS = DETECTION_CLASSES.map((c) => ({
  value: c,
  label: CLASS_LABELS[c],
  color: CLASS_COLORS[c],
}));

interface TabProps extends EventsPageProps {
  cameras: readonly CameraSummary[];
  cameraName(cameraId: string): string;
}

function TrackEvents({ search, onSearchChange, cameras, cameraName }: TabProps) {
  const filter = trackFilterQuery(search);
  const tracks = useInfiniteQuery({
    ...tracksQuery(filter.ok ? filter.query : {}),
    enabled: filter.ok,
  });
  const dogsResult = useQuery(dogsQuery());
  const dogs = useMemo(() => dogsResult.data?.dogs ?? [], [dogsResult.data]);
  const zones = useQuery({
    ...zonesQuery(search.camera ?? ""),
    enabled: search.camera !== undefined,
  });

  const set = (patch: EventsSearchPatch) => onSearchChange(patchEventsSearch(search, patch));
  const list = useMemo(() => flattenPages(tracks.data?.pages ?? []), [tracks.data]);
  const zoneChoices = zoneOptions(zones.data ?? []);
  const minDurations: number[] = [...MIN_DURATION_OPTIONS];
  if (search.minDuration !== undefined && !minDurations.includes(search.minDuration)) {
    minDurations.push(search.minDuration);
  }
  const filtered = isFiltered(search, "tracks");
  const clear = () => onSearchChange(clearedEventsSearch(search));

  const closeDrawer = useCallback(
    () => onSearchChange(patchEventsSearch(search, { track: undefined })),
    [onSearchChange, search],
  );

  return (
    <>
      <FilterPanel
        label="Event filters"
        count={filterCount(search, "tracks")}
        onClear={clear}
        quick={
          <FilterChips
            label="Quick class filter"
            options={CLASS_CHIPS}
            value={search.class ?? null}
            onChange={(c) => set({ class: c ?? undefined })}
          />
        }
      >
        <CameraDayFilters search={search} set={set} cameras={cameras} />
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
          Dog
          <select
            value={search.dog === undefined ? "" : String(search.dog)}
            onChange={(e) => set({ dog: parseDogFilter(e.target.value) })}
          >
            <option value="">Any dog</option>
            {dogs
              .filter((d) => !d.archived)
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            <option value="not_ours">Not ours</option>
            <option value="unknown">Unknown</option>
            {typeof search.dog === "number" && !dogs.some((d) => d.id === search.dog) && (
              <option value={search.dog}>Dog #{search.dog}</option>
            )}
          </select>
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
      </FilterPanel>

      {tracks.isSuccess && (
        <p className={styles["muted"]}>
          {list.length}
          {tracks.hasNextPage ? "+" : ""} event{list.length === 1 ? "" : "s"}
        </p>
      )}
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
              dogs={dogs}
              selected={search.track === t.id}
              onOpen={() => set({ track: t.id })}
            />
          ))}
        </ul>
      )}

      <LoadMore pager={tracks} />

      {search.track !== undefined && (
        <EventDrawer
          key={search.track}
          trackId={search.track}
          cameraName={cameraName}
          blind={search.blind === true}
          onClose={closeDrawer}
        />
      )}
    </>
  );
}

/** The dog select's value as the filter: a dog id, "not_ours", "unknown" or none. */
export function parseDogFilter(value: string): EventsSearch["dog"] {
  if (value === "not_ours" || value === "unknown") return value;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function EventCard({
  track,
  cameraName,
  dogs,
  selected,
  onOpen,
}: {
  track: TrackSummary;
  cameraName: string;
  dogs: readonly Dog[];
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
      <div className={styles["cardBody"]}>
        <div className={styles["meta"]}>
          <span className={styles["chip"]}>
            <i className={styles["dot"]} style={{ background: CLASS_COLORS[track.class] }} />
            {CLASS_LABELS[track.class]}
          </span>
          {track.class === "dog" && track.identity && (
            <IdentityChip
              status={track.identity.status}
              dogId={track.identity.dogId}
              corrected={track.identity.corrected}
              dogs={dogs}
            />
          )}
        </div>
        <div className={styles["meta"]}>
          <span className={styles["camera"]}>{cameraName}</span>
        </div>
        <div className={styles["meta"]}>
          <time className="num" dateTime={new Date(track.startMs).toISOString()}>
            {formatEventTime(track.startMs)}
          </time>
          <span className={`${styles["muted"]} num`}>
            {track.endMs === null ? "ongoing" : formatDuration(trackDurationMs(track))}
          </span>
        </div>
      </div>
      <Link
        to="/timeline/$cameraId"
        params={{ cameraId: track.cameraId }}
        search={{ t: track.startMs - TRACK_PLAY_PREROLL_MS }}
        aria-label={`Play: ${label}`}
        className={styles["play"]}
      >
        <Icon name="play" size={20} />
        <span className={styles["playText"]}>Play</span>
      </Link>
    </li>
  );
}
