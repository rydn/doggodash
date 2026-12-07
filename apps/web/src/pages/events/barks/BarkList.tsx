// Barks tab of the events page: bark episodes newest first, with filters (camera, days, kind,
// attribution, review; quick kind chips, the rest in a bottom sheet on phones), a "barking now"
// chip per camera with an open episode, feed-style rows, infinite scroll, the detail sheet and
// "play" into the timeline.
import {
  BARK_ATTRIBUTIONS,
  BARK_KINDS,
  BARK_REVIEWS,
  type BarkEpisodeSummary,
  type CameraSummary,
} from "@doggodash/shared/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { errorMessage } from "../../../api/client.js";
import { FilterChips, Icon } from "../../../components/ui/index.js";
import { analyticsStatusQuery } from "../../health/AnalyticsCard.js";
import { formatDuration } from "../../storage/format.js";
import styles from "../Events.module.css";
import {
  clearedEventsSearch,
  type EventsSearch,
  type EventsSearchPatch,
  episodeFilterQuery,
  filterCount,
  isFiltered,
  patchEventsSearch,
} from "../filters.js";
import { formatEventTime } from "../labels.js";
import { CameraDayFilters, FilterPanel, LoadMore } from "../list-parts.js";
import { BarkDrawer } from "./BarkDrawer.js";
import {
  ATTRIBUTION_LABELS,
  barkPlayMs,
  episodeDurationMs,
  KIND_COLORS,
  KIND_LABELS,
  percentText,
  REVIEW_LABELS,
} from "./bark-labels.js";
import { episodesQuery } from "./queries.js";

export interface BarkListProps {
  search: EventsSearch;
  onSearchChange(next: EventsSearch): void;
  cameras: readonly CameraSummary[];
  cameraName(cameraId: string): string;
}

/** Newest first; repeated rows (a page boundary moving during a refetch) are dropped. */
export function flattenEpisodePages(
  pages: readonly { items: readonly BarkEpisodeSummary[] }[],
): BarkEpisodeSummary[] {
  const seen = new Set<number>();
  const out: BarkEpisodeSummary[] = [];
  for (const page of pages) {
    for (const ep of page.items) {
      if (seen.has(ep.id)) continue;
      seen.add(ep.id);
      out.push(ep);
    }
  }
  return out;
}

/**
 * The episodes open right now, one per camera: the status's openEpisodeId first, then open
 * episodes of the loaded list (in case the status lags behind the bark.started event).
 */
export function barkingNow(
  status: readonly { cameraId: string; audio: { openEpisodeId: number | null } | null }[],
  listed: readonly Pick<BarkEpisodeSummary, "id" | "cameraId" | "endMs">[],
): { cameraId: string; episodeId: number }[] {
  const out = new Map<string, number>();
  for (const c of status) {
    const id = c.audio?.openEpisodeId;
    if (id != null) out.set(c.cameraId, id);
  }
  for (const ep of listed) {
    if (ep.endMs === null && !out.has(ep.cameraId)) out.set(ep.cameraId, ep.id);
  }
  return [...out].map(([cameraId, episodeId]) => ({ cameraId, episodeId }));
}

const KIND_CHIPS = BARK_KINDS.map((k) => ({
  value: k,
  label: KIND_LABELS[k],
  color: KIND_COLORS[k],
}));

export function BarkList({ search, onSearchChange, cameras, cameraName }: BarkListProps) {
  const filter = episodeFilterQuery(search);
  const episodes = useInfiniteQuery({
    ...episodesQuery(filter.ok ? filter.query : {}),
    enabled: filter.ok,
  });
  const status = useQuery(analyticsStatusQuery());

  const set = (patch: EventsSearchPatch) => onSearchChange(patchEventsSearch(search, patch));
  const list = useMemo(() => flattenEpisodePages(episodes.data?.pages ?? []), [episodes.data]);
  const now = barkingNow(status.data?.cameras ?? [], list);
  const filtered = isFiltered(search, "barks");
  const nowMs = Date.now();

  const closeDrawer = useCallback(
    () => onSearchChange(patchEventsSearch(search, { episode: undefined })),
    [onSearchChange, search],
  );

  return (
    <>
      <FilterPanel
        label="Bark filters"
        count={filterCount(search, "barks")}
        onClear={() => onSearchChange(clearedEventsSearch(search))}
        quick={
          <FilterChips
            label="Quick kind filter"
            options={KIND_CHIPS}
            value={search.kind ?? null}
            onChange={(k) => set({ kind: k ?? undefined })}
          />
        }
      >
        <CameraDayFilters search={search} set={set} cameras={cameras} />
        <label>
          Kind
          <select
            value={search.kind ?? ""}
            onChange={(e) => set({ kind: BARK_KINDS.find((k) => k === e.target.value) })}
          >
            <option value="">Any kind</option>
            {BARK_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Dog
          <select
            value={search.attribution ?? ""}
            onChange={(e) =>
              set({ attribution: BARK_ATTRIBUTIONS.find((a) => a === e.target.value) })
            }
          >
            <option value="">Any</option>
            {BARK_ATTRIBUTIONS.map((a) => (
              <option key={a} value={a}>
                {ATTRIBUTION_LABELS[a]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Review
          <select
            value={search.review ?? ""}
            onChange={(e) => set({ review: BARK_REVIEWS.find((r) => r === e.target.value) })}
          >
            <option value="">Any review</option>
            {BARK_REVIEWS.map((r) => (
              <option key={r} value={r}>
                {REVIEW_LABELS[r]}
              </option>
            ))}
          </select>
        </label>
      </FilterPanel>

      {now.length > 0 && (
        <section className={styles["now"]} aria-label="Barking now">
          {now.map((n) => (
            <button
              key={n.cameraId}
              type="button"
              className={styles["nowChip"]}
              onClick={() => set({ episode: n.episodeId })}
            >
              Barking now: {cameraName(n.cameraId)}
            </button>
          ))}
        </section>
      )}

      {episodes.isSuccess && (
        <p className={styles["muted"]}>
          {list.length}
          {episodes.hasNextPage ? "+" : ""} bark episode{list.length === 1 ? "" : "s"}
        </p>
      )}
      {!filter.ok && <p className={styles["muted"]}>{filter.reason}</p>}
      {filter.ok && episodes.isPending && <p className={styles["muted"]}>Loading barks…</p>}
      {episodes.isError && !episodes.isFetchNextPageError && (
        <p role="alert" className={styles["error"]}>
          Could not load barks: {errorMessage(episodes.error)}
        </p>
      )}
      {filter.ok && episodes.isSuccess && list.length === 0 && (
        <p className={styles["muted"]}>
          {filtered
            ? "No barks match these filters."
            : "No barks yet. They appear here when a camera hears a dog bark, howl, whine or growl."}
        </p>
      )}

      {list.length > 0 && (
        <ul className={styles["rows"]} aria-label="Barks">
          {list.map((ep) => (
            <BarkRow
              key={ep.id}
              episode={ep}
              cameraName={cameraName(ep.cameraId)}
              nowMs={nowMs}
              selected={search.episode === ep.id}
              onOpen={() => set({ episode: ep.id })}
            />
          ))}
        </ul>
      )}

      <LoadMore pager={episodes} />

      {search.episode !== undefined && (
        <BarkDrawer
          key={search.episode}
          episodeId={search.episode}
          cameraName={cameraName}
          onClose={closeDrawer}
        />
      )}
    </>
  );
}

function BarkRow({
  episode: ep,
  cameraName,
  nowMs,
  selected,
  onOpen,
}: {
  episode: BarkEpisodeSummary;
  cameraName: string;
  nowMs: number;
  selected: boolean;
  onOpen(): void;
}) {
  const label = `${KIND_LABELS[ep.kind]}, ${cameraName}, ${formatEventTime(ep.startMs)}`;
  return (
    <li className={styles["row"]} aria-current={selected ? "true" : undefined}>
      <button
        type="button"
        className={styles["rowMain"]}
        onClick={onOpen}
        aria-label={`Details: ${label}`}
      >
        <span className={styles["rowLine"]}>
          <span className={styles["chip"]}>
            <i className={styles["dot"]} style={{ background: KIND_COLORS[ep.kind] }} />
            {KIND_LABELS[ep.kind]}
          </span>
          <span className={styles["camera"]}>{cameraName}</span>
        </span>
        <span className={styles["rowLine"]}>
          <time className="num" dateTime={new Date(ep.startMs).toISOString()}>
            {formatEventTime(ep.startMs)}
          </time>
          <span className={`${styles["muted"]} num`}>
            {ep.endMs === null ? "ongoing" : formatDuration(episodeDurationMs(ep, nowMs))}
          </span>
          {ep.barkCount !== null && (
            <span className="num">
              {ep.barkCount} bark{ep.barkCount === 1 ? "" : "s"}
            </span>
          )}
          {ep.confidence !== null && (
            <span className={`${styles["muted"]} num`}>{percentText(ep.confidence)}</span>
          )}
        </span>
        <span className={styles["rowLine"]}>
          <span className={styles["muted"]}>{ATTRIBUTION_LABELS[ep.attribution]}</span>
          <span className={styles["badge"]} data-review={ep.review}>
            {REVIEW_LABELS[ep.review]}
          </span>
        </span>
      </button>
      <Link
        to="/timeline/$cameraId"
        params={{ cameraId: ep.cameraId }}
        search={{ t: barkPlayMs(ep) }}
        aria-label={`Play: ${label}`}
        className={styles["play"]}
      >
        <Icon name="play" size={20} />
        <span className={styles["playText"]}>Play</span>
      </Link>
    </li>
  );
}
