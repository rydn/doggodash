// Quick bark review (/barks/review, docs/ui-design.md 5.1): one ended, unreviewed bark episode
// at a time with its clip, waveform and big answer buttons. A tap labels the episode through
// POST /api/audio/labels (same kind confirms, another kind or "other dog" corrects, "not a dog"
// rejects, "unsure" leaves it unreviewed), advances at once and offers Undo (PATCH the previous
// label back, or DELETE the new one). Writes are chained per episode so an undo lands after the
// label it reverts. Episodes in a held-out labelled span are reviewed blind.
import type { AudioLabel, BarkKind } from "@doggodash/shared/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useReducer, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { Button, EmptyState, IconButton, Skeleton, useToast } from "../../components/ui/index.js";
import { isShortcutBlocked } from "../../components/ui/keyboard.js";
import { AUDIO_LABEL_NAMES, BARK_KIND_LABELS } from "../audio-label/labels.js";
import { invalidateAfterLabelling } from "../audio-label/queries.js";
import { CorrectionSheet } from "../tag/CorrectionSheet.js";
import { BarkCard } from "./BarkCard.js";
import styles from "./Barks.module.css";
import {
  BARK_REFILL_BELOW,
  type BarkChoice,
  barkProgress,
  barkProgressLabel,
  barkQueueReducer,
  choiceForKey,
  choiceLabel,
  initialBarkQueue,
  isHeldOut,
  kindOrder,
  labelFor,
  undoFor,
  undoRequest,
} from "./bark-queue.js";
import {
  barkQueuePageQuery,
  episodeQuery,
  labelSpansQuery,
  revertBarkLabel,
  saveBarkLabel,
} from "./queries.js";

function saveErrorMessage(error: unknown): string {
  return `Could not save the label: ${errorMessage(error)}`;
}

export function BarkQueuePage() {
  const client = useQueryClient();
  const toast = useToast();
  const [state, dispatch] = useReducer(barkQueueReducer, undefined, initialBarkQueue);
  const stateRef = useRef(state);
  stateRef.current = state;

  const cameras = useQuery(camerasQuery());
  const spans = useQuery(labelSpansQuery());
  const page = useQuery(barkQueuePageQuery(state.cursor));
  const current = state.items[0];
  const next = state.items[1];
  const detail = useQuery({ ...episodeQuery(current?.id ?? 0), enabled: current !== undefined });
  const currentDetail = detail.data && detail.data.id === current?.id ? detail.data : undefined;

  // Blind until the spans are known: never flash a prediction of a held-out episode.
  const blind = current ? !spans.isSuccess || isHeldOut(current, spans.data) : false;
  const kinds = kindOrder(current && !blind ? current.kind : null);

  const [unlocked, setUnlocked] = useState(false);
  const [toggleSeq, setToggleSeq] = useState(0);
  const [changeTrack, setChangeTrack] = useState<number | null>(null);

  /** The last write per episode; it resolves to the label saved (null after a revert). */
  const writes = useRef(new Map<number, Promise<AudioLabel | null>>());
  const lastToast = useRef<number | null>(null);

  useEffect(() => {
    if (page.data) {
      dispatch({
        type: "load",
        cursor: state.cursor,
        episodes: page.data.items,
        nextCursor: page.data.nextCursor,
      });
    }
  }, [page.data, state.cursor]);

  useEffect(() => {
    if (state.loaded && state.items.length < BARK_REFILL_BELOW && state.nextCursor !== null) {
      dispatch({ type: "more" });
    }
  }, [state.loaded, state.items.length, state.nextCursor]);

  useEffect(() => {
    if (next) void client.prefetchQuery(episodeQuery(next.id));
  }, [client, next]);

  const chain = (
    episodeId: number,
    step: (saved: AudioLabel | null | undefined) => Promise<AudioLabel | null>,
  ) => {
    const before = writes.current.get(episodeId) ?? Promise.resolve(undefined);
    const write = before.catch(() => undefined).then(step);
    writes.current.set(episodeId, write);
    // Kept after it settles: a later undo reads the label it saved.
    void write.catch(() => undefined).finally(() => void invalidateAfterLabelling(client));
    return write;
  };

  const showToast = (opts: Parameters<typeof toast.show>[0]) => {
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = toast.show(opts);
  };

  const undo = (episodeId?: number) => {
    const handled = stateRef.current.handled;
    const entry =
      episodeId === undefined ? handled.at(-1) : handled.find((h) => h.episode.id === episodeId);
    if (!entry) return;
    dispatch({ type: "undo", episodeId: entry.episode.id });
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = null;
    if (entry.choice === "skip") return;
    chain(entry.episode.id, async (saved) => {
      // Nothing was saved (the label write failed): nothing to revert.
      if (!saved) return null;
      await revertBarkLabel(undoRequest(entry.previous, saved.id));
      return null;
    }).catch((error: unknown) => showToast({ message: saveErrorMessage(error), tone: "danger" }));
  };

  const ready = current !== undefined && currentDetail !== undefined;

  const act = (choice: BarkChoice) => {
    const episode = stateRef.current.items[0];
    if (!episode || !ready) return;
    const previous = undoFor(currentDetail);
    dispatch({ type: "act", choice, previous });
    showToast({
      message: choiceLabel(choice),
      action: { label: "Undo", onAction: () => undo(episode.id) },
    });
    const body = labelFor(episode, choice, Date.now());
    if (body === null) return;
    chain(episode.id, () => saveBarkLabel(body)).catch((error: unknown) => {
      dispatch({ type: "fail", episodeId: episode.id });
      showToast({ message: saveErrorMessage(error), tone: "danger" });
    });
  };

  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e) => {
    // Not behind an open sheet (the Shell's More sheet, the correction sheet), nor a key a
    // control already handled.
    if (changeTrack !== null || isShortcutBlocked(e)) return;
    const hit = choiceForKey(e.key, kinds);
    if (hit === null) return;
    e.preventDefault();
    if (hit === "undo") undo();
    else if (hit === "play") setToggleSeq((s) => s + 1);
    else act(hit);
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
    <div className={styles["queue"]}>
      <header className={styles["header"]}>
        <div className={styles["titleRow"]}>
          <h1>Review barks</h1>
          <IconButton
            icon="undo"
            label="Undo"
            disabled={state.handled.length === 0}
            onClick={() => undo()}
          />
        </div>
        <p className={styles["progress"]} aria-live="polite">
          {barkProgressLabel(barkProgress(state))}
        </p>
      </header>

      {page.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the barks: {errorMessage(page.error)}
        </p>
      )}

      {current ? (
        <>
          <BarkCard
            key={current.id}
            episode={current}
            detail={currentDetail}
            cameraName={cameraName}
            blind={blind}
            autoplay={unlocked}
            toggleSeq={toggleSeq}
            onPlayed={() => setUnlocked(true)}
            onChangeDog={setChangeTrack}
          />
          <div className={styles["bar"]}>
            <AnswerButtons kinds={kinds} blind={blind} disabled={!ready} onChoice={act} />
            {detail.isError && (
              <p role="alert" className={styles["error"]}>
                Could not load the bark: {errorMessage(detail.error)}
              </p>
            )}
          </div>
        </>
      ) : done ? (
        <EmptyState
          icon="check"
          title="All caught up"
          body="Every ended bark has been reviewed."
          action={
            <span className={styles["links"]}>
              <Link to="/barks">Barks</Link>
              <Link to="/audio/label">Label an hour</Link>
            </span>
          }
        />
      ) : (
        !page.isError && <Skeleton variant="tile" />
      )}

      <CorrectionSheet trackId={changeTrack} onClose={() => setChangeTrack(null)} />
    </div>
  );
}

function Kbd({ children }: { children: string }) {
  return (
    <kbd className={styles["kbd"]} aria-hidden>
      {children}
    </kbd>
  );
}

function AnswerButtons({
  kinds,
  blind,
  disabled,
  onChoice,
}: {
  kinds: readonly BarkKind[];
  blind: boolean;
  disabled: boolean;
  onChoice(choice: BarkChoice): void;
}) {
  const [first, ...rest] = kinds;
  const kindButtons = blind ? kinds : rest;
  return (
    <fieldset className={styles["answers"]} aria-label="Answer">
      {!blind && first && (
        <Button
          variant="primary"
          size="lg"
          block
          disabled={disabled}
          aria-keyshortcuts="1"
          onClick={() => onChoice(first)}
        >
          Yes, {BARK_KIND_LABELS[first].toLowerCase()}
          <Kbd>1</Kbd>
        </Button>
      )}
      <div className={styles["kindButtons"]}>
        {kindButtons.map((kind) => {
          const key = String(kinds.indexOf(kind) + 1);
          return (
            <Button
              key={kind}
              size="lg"
              disabled={disabled}
              aria-keyshortcuts={key}
              onClick={() => onChoice(kind)}
            >
              {BARK_KIND_LABELS[kind]}
              <Kbd>{key}</Kbd>
            </Button>
          );
        })}
      </div>
      <div className={styles["otherAnswers"]}>
        {(
          [
            ["not_dog", "N"],
            ["other_dog", "O"],
            ["unsure", "U"],
          ] as const
        ).map(([label, key]) => (
          <Button
            key={label}
            size="lg"
            disabled={disabled}
            aria-keyshortcuts={key}
            onClick={() => onChoice(label)}
          >
            {AUDIO_LABEL_NAMES[label]}
            <Kbd>{key}</Kbd>
          </Button>
        ))}
        <Button
          size="lg"
          variant="ghost"
          icon="skip"
          disabled={disabled}
          aria-keyshortcuts="S"
          onClick={() => onChoice("skip")}
        >
          Skip
          <Kbd>S</Kbd>
        </Button>
      </div>
    </fieldset>
  );
}
