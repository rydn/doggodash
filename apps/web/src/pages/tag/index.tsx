// Quick dog tagging queue (/dogs/tag, docs/ui-design.md 4.1): one closed dog track at a time, a
// big picture and one-tap dog buttons; a tap tags the whole track (PUT correction), advances at
// once and offers Undo. Mode "unknown" lists tracks without an identity, "guesses" the matcher's
// unconfirmed dog guesses. The guess comes only from the blind identity detail: a held-out track
// never shows one (and is dropped from the guesses queue).
import type { TrackCorrectionRequest, TrackIdentity } from "@doggodash/shared/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useReducer, useRef } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsById, dogsQuery, keyedDogs } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import {
  EmptyState,
  IconButton,
  SegmentedControl,
  Skeleton,
  useToast,
} from "../../components/ui/index.js";
import { isShortcutBlocked } from "../../components/ui/keyboard.js";
import { DogButtons } from "./DogButtons.js";
import {
  correctionErrorMessage,
  invalidateIdentity,
  tagPageQuery,
  trackIdentityQuery,
  writeCorrection,
} from "./queries.js";
import styles from "./Tag.module.css";
import { TagCard } from "./TagCard.js";
import {
  actionForKey,
  actionLabel,
  correctionFor,
  initialQueue,
  progress,
  progressLabel,
  queueReducer,
  REFILL_BELOW,
  type TagAction,
  undoEntryFor,
  visibleGuess,
} from "./tag-queue.js";
import type { TagMode, TagSearch } from "./tag-search.js";

export interface TagQueuePageProps {
  search: TagSearch;
  onSearchChange: (next: TagSearch) => void;
}

const MODE_OPTIONS: { value: TagMode; label: string }[] = [
  { value: "unknown", label: "Unknown" },
  { value: "guesses", label: "Check guesses" },
];

export function TagQueuePage({ search, onSearchChange }: TagQueuePageProps) {
  const mode: TagMode = search.mode ?? "unknown";
  return (
    <TagQueue
      key={mode}
      mode={mode}
      onModeChange={(next) => onSearchChange(next === "guesses" ? { mode: "guesses" } : {})}
    />
  );
}

function TagQueue({
  mode,
  onModeChange,
}: {
  mode: TagMode;
  onModeChange: (mode: TagMode) => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const [state, dispatch] = useReducer(queueReducer, mode, initialQueue);
  const stateRef = useRef(state);
  stateRef.current = state;

  const dogs = useQuery(dogsQuery());
  const cameras = useQuery(camerasQuery());
  const page = useQuery(tagPageQuery(mode, state.cursor));
  const current = state.items[0];
  const next = state.items[1];
  const detail = useQuery({
    ...trackIdentityQuery(current?.id ?? 0),
    enabled: current !== undefined,
  });
  const currentDetail: TrackIdentity | undefined =
    detail.data && detail.data.trackId === current?.id ? detail.data : undefined;

  const keyed = keyedDogs(dogs.data?.dogs);
  const byId = dogsById(dogs.data?.dogs);
  const guess = visibleGuess(currentDetail);
  const guessDog = guess ? byId.get(guess.dogId) : undefined;

  /** Writes in flight per track, chained so an undo lands after the tag it reverts. */
  const writes = useRef(new Map<number, Promise<unknown>>());
  const lastToast = useRef<number | null>(null);

  useEffect(() => {
    if (page.data) {
      dispatch({
        type: "load",
        cursor: state.cursor,
        tracks: page.data.tracks,
        nextCursor: page.data.nextCursor,
      });
    }
  }, [page.data, state.cursor]);

  useEffect(() => {
    if (state.loaded && state.items.length < REFILL_BELOW && state.nextCursor !== null) {
      dispatch({ type: "more" });
    }
  }, [state.loaded, state.items.length, state.nextCursor]);

  useEffect(() => {
    if (next) void client.prefetchQuery(trackIdentityQuery(next.id));
  }, [client, next]);

  // "guesses" checks visible guesses only: a held-out (blind), corrected or no longer guessed
  // track leaves this queue once its detail is known (never while our own write is in flight).
  const dropId =
    mode === "guesses" && currentDetail && !detail.isFetching && !visibleGuess(currentDetail)
      ? currentDetail.trackId
      : null;
  useEffect(() => {
    if (dropId !== null && !writes.current.has(dropId)) dispatch({ type: "drop", trackId: dropId });
  }, [dropId]);

  const runWrite = (trackId: number, body: TrackCorrectionRequest | null) => {
    const before = writes.current.get(trackId) ?? Promise.resolve();
    const write = before.catch(() => undefined).then(() => writeCorrection(trackId, body));
    writes.current.set(trackId, write);
    void write
      .then(
        (saved) => client.setQueryData(trackIdentityQuery(trackId).queryKey, saved),
        () => undefined,
      )
      .finally(() => {
        if (writes.current.get(trackId) === write) writes.current.delete(trackId);
        void invalidateIdentity(client);
      });
    return write;
  };

  const showToast = (opts: Parameters<typeof toast.show>[0]) => {
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = toast.show(opts);
  };

  const undo = (trackId?: number) => {
    const handled = stateRef.current.handled;
    const entry =
      trackId === undefined ? handled.at(-1) : handled.find((h) => h.track.id === trackId);
    if (!entry) return;
    dispatch({ type: "undo", trackId: entry.track.id });
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = null;
    if (entry.action.kind === "skip") return;
    runWrite(entry.track.id, entry.previous).catch((error: unknown) =>
      showToast({ message: correctionErrorMessage(error), tone: "danger" }),
    );
  };

  const act = (action: TagAction) => {
    const track = stateRef.current.items[0];
    if (!track) return;
    const previous = undoEntryFor(currentDetail);
    dispatch({ type: "act", action, previous });
    showToast({
      message: actionLabel(action, byId),
      action: { label: "Undo", onAction: () => undo(track.id) },
    });
    const body = correctionFor(action);
    if (body === null) return;
    runWrite(track.id, body).catch((error: unknown) => {
      dispatch({ type: "fail", trackId: track.id });
      showToast({ message: correctionErrorMessage(error), tone: "danger" });
    });
  };

  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e) => {
    // Not behind an open sheet (the Shell's More sheet), nor a key a control already handled.
    if (isShortcutBlocked(e)) return;
    const hit = actionForKey(
      e.key,
      keyed.map((d) => d.id),
    );
    if (hit === null) return;
    e.preventDefault();
    if (hit === "undo") undo();
    else if (current) act(hit);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const cameraName = (cameraId: string) =>
    cameras.data?.find((c) => c.id === cameraId)?.name ?? cameraId;
  const done = state.loaded && state.items.length === 0 && state.nextCursor === null;

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <div className={styles["titleRow"]}>
          <h1>Tag dogs</h1>
          <IconButton
            icon="undo"
            label="Undo"
            disabled={state.handled.length === 0}
            onClick={() => undo()}
          />
        </div>
        <SegmentedControl
          label="Queue"
          options={MODE_OPTIONS}
          value={mode}
          onChange={onModeChange}
          block
        />
        <p className={styles["progress"]} aria-live="polite">
          {progressLabel(progress(state))}
        </p>
      </header>

      {page.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the tracks: {errorMessage(page.error)}
        </p>
      )}
      {dogs.isSuccess && keyed.length === 0 && (
        <p className={styles["note"]}>
          No dogs yet: <Link to="/dogs">add your dogs</Link> to tag tracks with them.
        </p>
      )}

      {current ? (
        <>
          <TagCard
            key={current.id}
            track={current}
            detail={currentDetail}
            cameraName={cameraName(current.cameraId)}
            guess={guessDog && guess ? { dog: guessDog, confidence: guess.confidence } : null}
          />
          <div className={styles["bar"]}>
            <DogButtons
              dogs={keyed}
              highlightDogId={guessDog ? guessDog.id : null}
              skip
              onAction={act}
            />
          </div>
        </>
      ) : done ? (
        <EmptyState
          icon="check"
          title="All caught up"
          body={
            mode === "guesses"
              ? "No guesses left to check."
              : "Every closed dog track has an identity."
          }
          action={
            <span className={styles["links"]}>
              <Link to="/identity/label">Label crops</Link>
              <Link to="/identity/review">Review</Link>
            </span>
          }
        />
      ) : (
        !page.isError && <Skeleton variant="tile" />
      )}
    </div>
  );
}
