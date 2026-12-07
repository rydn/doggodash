// Captions tab of the events page (docs/summaries-design.md 2.4): full-text search over the VLM's
// captions, newest first, with kind, behaviour, camera and day filters kept in the URL. A row
// opens the existing track or bark drawer on this tab. It is its own tab and never narrows the
// Tracks or Barks tabs. Captions stay searchable when the VLM is off (it only stops writing new
// ones); with none at all the tab explains how to turn captions on. Held-out captions never
// come back from the server, so nothing here can reveal one.
import {
  type CameraSummary,
  type CaptionHit,
  TRACK_PLAY_PREROLL_MS,
  VLM_BEHAVIOURS,
  VLM_SUBJECT_KINDS,
} from "@doggodash/shared/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { vlmStatusQuery } from "../../components/captions/queries.js";
import { EmptyState, FilterChips, Icon, useNow } from "../../components/ui/index.js";
import { BarkDrawer } from "./barks/BarkDrawer.js";
import {
  BEHAVIOUR_LABELS,
  captionMetaText,
  captionsEmptyKind,
  flattenCaptionPages,
  highlightCaption,
  SUBJECT_CHIP_LABELS,
  SUBJECT_LABELS,
} from "./caption-search-math.js";
import { EventDrawer } from "./EventDrawer.js";
import styles from "./Events.module.css";
import {
  captionFilterQuery,
  clearedEventsSearch,
  type EventsSearch,
  type EventsSearchPatch,
  filterCount,
  patchEventsSearch,
} from "./filters.js";
import { formatEventTime } from "./labels.js";
import { CameraDayFilters, FilterPanel, LoadMore } from "./list-parts.js";
import { anyCaptionQuery, captionSearchQuery } from "./queries.js";

/** Typing writes the search text to the URL after this pause. */
export const CAPTION_SEARCH_DEBOUNCE_MS = 300;

const SUBJECT_CHIPS = VLM_SUBJECT_KINDS.map((k) => ({ value: k, label: SUBJECT_CHIP_LABELS[k] }));

export interface CaptionsTabProps {
  search: EventsSearch;
  onSearchChange(next: EventsSearch): void;
  cameras: readonly CameraSummary[];
  cameraName(cameraId: string): string;
}

export function CaptionsTab({ search, onSearchChange, cameras, cameraName }: CaptionsTabProps) {
  const filter = captionFilterQuery(search);
  const captions = useInfiniteQuery({
    ...captionSearchQuery(filter.ok ? filter.query : {}),
    enabled: filter.ok,
  });
  const list = useMemo(() => flattenCaptionPages(captions.data?.pages ?? []), [captions.data]);
  const filtered = filterCount(search, "captions") > 0 || search.q !== undefined;
  const empty = filter.ok && captions.isSuccess && list.length === 0;
  // Only an empty result needs to know whether any caption exists and what the VLM is doing.
  const any = useQuery({ ...anyCaptionQuery(), enabled: empty && filtered });
  const vlm = useQuery({ ...vlmStatusQuery(), enabled: empty });
  const nowMs = useNow();

  const set = (patch: EventsSearchPatch) => onSearchChange(patchEventsSearch(search, patch));
  const clear = () => onSearchChange(clearedEventsSearch(search));
  const closeDrawer = useCallback(
    () => onSearchChange(patchEventsSearch(search, { track: undefined, episode: undefined })),
    [onSearchChange, search],
  );

  const emptyKind = captionsEmptyKind({
    filtered,
    anyCaptions: filtered ? (any.data ?? null) : false,
    vlmState: vlm.data?.state ?? null,
  });

  return (
    <>
      <CaptionSearchBox search={search} onSearchChange={onSearchChange} />
      <FilterPanel
        label="Caption filters"
        count={filterCount(search, "captions")}
        onClear={clear}
        quick={
          <FilterChips
            label="Caption kind"
            options={SUBJECT_CHIPS}
            value={search.subject ?? null}
            onChange={(k) => set({ subject: k ?? undefined })}
          />
        }
      >
        <CameraDayFilters search={search} set={set} cameras={cameras} />
        <label>
          Behaviour
          <select
            value={search.behaviour ?? ""}
            onChange={(e) => set({ behaviour: VLM_BEHAVIOURS.find((b) => b === e.target.value) })}
          >
            <option value="">Any behaviour</option>
            {VLM_BEHAVIOURS.map((b) => (
              <option key={b} value={b}>
                {BEHAVIOUR_LABELS[b]}
              </option>
            ))}
          </select>
        </label>
      </FilterPanel>

      {captions.isSuccess && list.length > 0 && (
        <p className={styles["muted"]}>
          {list.length}
          {captions.hasNextPage ? "+" : ""} caption{list.length === 1 ? "" : "s"}. Automatic
          captions can be wrong.
        </p>
      )}
      {!filter.ok && <p className={styles["muted"]}>{filter.reason}</p>}
      {filter.ok && captions.isPending && <p className={styles["muted"]}>Loading captions…</p>}
      {captions.isError && !captions.isFetchNextPageError && (
        <p role="alert" className={styles["error"]}>
          Could not search captions: {errorMessage(captions.error)}
        </p>
      )}
      {empty && <CaptionsEmptyState kind={emptyKind} />}

      {list.length > 0 && (
        <ul className={styles["rows"]} aria-label="Captions">
          {list.map((hit) => (
            <CaptionRow
              key={hit.id}
              hit={hit}
              query={search.q ?? ""}
              cameraName={cameraName(hit.cameraId)}
              nowMs={nowMs}
              selected={
                hit.subjectKind === "track"
                  ? search.track === hit.subjectId
                  : search.episode === hit.subjectId
              }
              onOpen={() =>
                set(
                  hit.subjectKind === "track"
                    ? { track: hit.subjectId }
                    : { episode: hit.subjectId },
                )
              }
            />
          ))}
        </ul>
      )}

      <LoadMore pager={captions} />

      {search.track !== undefined && (
        <EventDrawer
          key={`track-${search.track}`}
          trackId={search.track}
          cameraName={cameraName}
          blind={search.blind === true}
          onClose={closeDrawer}
        />
      )}
      {search.episode !== undefined && (
        <BarkDrawer
          key={`bark-${search.episode}`}
          episodeId={search.episode}
          cameraName={cameraName}
          onClose={closeDrawer}
        />
      )}
    </>
  );
}

/**
 * The search box: local text while typing, written to the URL (?q) after a pause or on Enter.
 * A change of ?q from elsewhere (back, Clear) replaces the text.
 */
function CaptionSearchBox({
  search,
  onSearchChange,
}: {
  search: EventsSearch;
  onSearchChange(next: EventsSearch): void;
}) {
  const committed = search.q ?? "";
  const [text, setText] = useState(committed);
  // The latest search and callback, so a pending write never restores stale filters.
  const latest = useRef({ search, onSearchChange });
  latest.current = { search, onSearchChange };

  useEffect(() => {
    setText((prev) => (prev.trim() === committed ? prev : committed));
  }, [committed]);

  const commit = useCallback((value: string) => {
    const q = value.trim() || undefined;
    const { search: current, onSearchChange: change } = latest.current;
    if (q === current.q) return;
    change(patchEventsSearch(current, { q }));
  }, []);

  useEffect(() => {
    if (text.trim() === committed) return;
    const timer = setTimeout(() => commit(text), CAPTION_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, committed, commit]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    commit(text);
  };

  return (
    <form className={styles["searchBox"]} onSubmit={submit} aria-label="Caption search">
      <input
        type="search"
        aria-label="Search captions"
        placeholder="Search captions, e.g. digging fence"
        value={text}
        maxLength={100}
        enterKeyHint="search"
        onChange={(e) => setText(e.target.value)}
      />
    </form>
  );
}

function CaptionsEmptyState({ kind }: { kind: ReturnType<typeof captionsEmptyKind> }) {
  if (kind === "nothing_matches") {
    return <p className={styles["muted"]}>No captions match this search.</p>;
  }
  if (kind === "vlm_off") {
    return (
      <EmptyState
        icon="list"
        title="No captions yet"
        body="Auto captions are off. Turn them on in Settings (Auto captions) and the local model writes a short caption for each dog event and bark after it ends."
        action={<Link to="/settings">Open settings</Link>}
      />
    );
  }
  return (
    <EmptyState
      icon="list"
      title="No captions yet"
      body="Captions appear here once the captioning model has written them, one per dog event and bark after it ends. If auto captions are off, turn them on in Settings (Auto captions)."
      action={<Link to="/settings">Open settings</Link>}
    />
  );
}

function CaptionRow({
  hit,
  query,
  cameraName,
  nowMs,
  selected,
  onOpen,
}: {
  hit: CaptionHit;
  query: string;
  cameraName: string;
  nowMs: number;
  selected: boolean;
  onOpen(): void;
}) {
  const label = `${SUBJECT_LABELS[hit.subjectKind]}, ${cameraName}, ${formatEventTime(hit.startMs)}`;
  return (
    <li className={styles["row"]} aria-current={selected ? "true" : undefined}>
      <button
        type="button"
        className={`${styles["rowMain"]} ${styles["captionMain"]}`}
        onClick={onOpen}
        aria-label={`Details: ${label}`}
      >
        <span className={styles["rowLine"]}>
          <time className="num" dateTime={new Date(hit.startMs).toISOString()}>
            {formatEventTime(hit.startMs)}
          </time>
          <span className={styles["camera"]}>{cameraName}</span>
          <span className={styles["badge"]}>{SUBJECT_LABELS[hit.subjectKind]}</span>
          {hit.topBehaviour && (
            <span className={styles["badge"]}>{BEHAVIOUR_LABELS[hit.topBehaviour]}</span>
          )}
        </span>
        <span className={styles["captionText"]}>
          {highlightCaption(hit.text, query).map((seg, i) =>
            seg.match ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: runs of one fixed string, never reordered
              <mark key={i}>{seg.text}</mark>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: runs of one fixed string, never reordered
              <span key={i}>{seg.text}</span>
            ),
          )}
        </span>
        <span className={styles["captionSource"]}>{captionMetaText(hit, nowMs)}</span>
      </button>
      <Link
        to="/timeline/$cameraId"
        params={{ cameraId: hit.cameraId }}
        search={{ t: hit.startMs - TRACK_PLAY_PREROLL_MS }}
        aria-label={`Play: ${label}`}
        className={styles["play"]}
      >
        <Icon name="play" size={20} />
        <span className={styles["playText"]}>Play</span>
      </Link>
    </li>
  );
}
