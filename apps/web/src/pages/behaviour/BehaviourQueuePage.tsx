// Behaviour review (/behaviour/review, docs/phase6-design.md 3.5): one candidate window at a time
// with its looped clip and big answer buttons. A tap saves one user label over the window
// (POST /api/behaviour/labels), advances at once and offers Undo (DELETE the saved label). Writes
// are chained per window so an undo lands after the label it reverts. Held-out windows come blind
// from the server (no scores, caption or dog) and the card shows none of them.
import type { BehaviourLabel } from "@doggodash/shared/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useReducer, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { camerasQuery } from "../../api/queries.js";
import { Button, EmptyState, IconButton, Skeleton, useToast } from "../../components/ui/index.js";
import { isShortcutBlocked } from "../../components/ui/keyboard.js";
import styles from "./Behaviour.module.css";
import { BehaviourCard } from "./BehaviourCard.js";
import {
  BEHAVIOUR_CHOICES,
  BEHAVIOUR_LABEL_NAMES,
  BEHAVIOUR_REFILL_BELOW,
  type BehaviourChoice,
  behaviourProgressLabel,
  behaviourQueueReducer,
  choiceForKey,
  choiceLabel,
  initialBehaviourQueue,
  labelFor,
  reviewLimit,
  windowKey,
} from "./behaviour-queue.js";
import {
  BEHAVIOUR_REVIEW_LIMIT,
  behaviourReviewQuery,
  behaviourStatusQuery,
  deleteBehaviourLabel,
  saveBehaviourLabel,
} from "./queries.js";

function saveErrorMessage(error: unknown): string {
  return `Could not save the label: ${errorMessage(error)}`;
}

export function BehaviourQueuePage() {
  const client = useQueryClient();
  const toast = useToast();
  const [state, dispatch] = useReducer(behaviourQueueReducer, undefined, initialBehaviourQueue);
  const stateRef = useRef(state);
  stateRef.current = state;

  const cameras = useQuery(camerasQuery());
  const status = useQuery(behaviourStatusQuery());
  // The limit only grows with skips; a new limit is a new key, so the cache never mixes them.
  const limit = reviewLimit(state, BEHAVIOUR_REVIEW_LIMIT);
  const page = useQuery(behaviourReviewQuery(limit));
  const current = state.items[0];

  const [unlocked, setUnlocked] = useState(false);
  const [toggleSeq, setToggleSeq] = useState(0);

  /** The last write per window; it resolves to the label saved (null after a revert). */
  const writes = useRef(new Map<string, Promise<BehaviourLabel | null>>());
  const lastToast = useRef<number | null>(null);

  useEffect(() => {
    if (page.data) {
      dispatch({ type: "load", items: page.data.items, remaining: page.data.remaining });
    }
  }, [page.data]);

  // Running low: ask again (labelled windows have left the server's queue by then).
  const low = state.loaded && state.items.length < BEHAVIOUR_REFILL_BELOW && state.remaining > 0;
  const handledCount = state.handled.length;
  useEffect(() => {
    if (low && handledCount > 0) {
      void client.invalidateQueries({ queryKey: queryKeys.behaviour.review() });
    }
  }, [client, low, handledCount]);

  const chain = (
    key: string,
    step: (saved: BehaviourLabel | null | undefined) => Promise<BehaviourLabel | null>,
  ) => {
    const before = writes.current.get(key) ?? Promise.resolve(undefined);
    const write = before.catch(() => undefined).then(step);
    writes.current.set(key, write);
    // Kept after it settles: a later undo reads the label it saved.
    void write
      .catch(() => undefined)
      .finally(() => void client.invalidateQueries({ queryKey: queryKeys.behaviour.all() }));
    return write;
  };

  const showToast = (opts: Parameters<typeof toast.show>[0]) => {
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = toast.show(opts);
  };

  const undo = (key?: string) => {
    const handled = stateRef.current.handled;
    const entry =
      key === undefined ? handled.at(-1) : handled.find((h) => windowKey(h.item) === key);
    if (!entry) return;
    const entryKey = windowKey(entry.item);
    dispatch({ type: "undo", key: entryKey });
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = null;
    if (entry.choice === "skip") return;
    chain(entryKey, async (saved) => {
      // Nothing was saved (the label write failed): nothing to revert.
      if (!saved) return null;
      await deleteBehaviourLabel(saved.id);
      return null;
    }).catch((error: unknown) => showToast({ message: saveErrorMessage(error), tone: "danger" }));
  };

  const act = (choice: BehaviourChoice) => {
    const item = stateRef.current.items[0];
    if (!item) return;
    const key = windowKey(item);
    dispatch({ type: "act", choice });
    showToast({
      message: choiceLabel(choice),
      action: { label: "Undo", onAction: () => undo(key) },
    });
    const body = labelFor(item, choice);
    if (body === null) return;
    chain(key, () => saveBehaviourLabel(body)).catch((error: unknown) => {
      dispatch({ type: "fail", key });
      showToast({ message: saveErrorMessage(error), tone: "danger" });
    });
  };

  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e) => {
    // Not behind an open sheet (the Shell's More sheet), nor a key a control already handled.
    if (isShortcutBlocked(e)) return;
    const hit = choiceForKey(e.key);
    if (hit === null) return;
    if (hit !== "undo" && !stateRef.current.items[0]) return;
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
  const done = state.loaded && state.items.length === 0;
  const noHead = status.data !== undefined && status.data.head === null;

  return (
    <div className={styles["queue"]}>
      <header className={styles["header"]}>
        <div className={styles["titleRow"]}>
          <h1>Review behaviour</h1>
          <IconButton
            icon="undo"
            label="Undo"
            disabled={state.handled.length === 0}
            onClick={() => undo()}
          />
        </div>
        <p className={styles["progress"]} aria-live="polite">
          {behaviourProgressLabel(state)}
        </p>
      </header>

      {page.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the windows: {errorMessage(page.error)}
        </p>
      )}

      {current ? (
        <>
          <BehaviourCard
            key={windowKey(current)}
            item={current}
            cameraName={cameraName}
            autoplay={unlocked}
            toggleSeq={toggleSeq}
            onPlayed={() => setUnlocked(true)}
          />
          <div className={styles["bar"]}>
            <AnswerButtons onChoice={act} />
          </div>
        </>
      ) : done ? (
        <EmptyState
          icon="check"
          title={noHead ? "Nothing to review yet" : "All caught up"}
          body={
            noHead
              ? "Windows appear once a dog is seen moving slowly (eating, sniffing, digging). Your labels train the first model."
              : state.remaining > 0
                ? "Only windows you skipped are left."
                : "Every candidate window has been labelled."
          }
          action={
            <span className={styles["links"]}>
              <Link to="/behaviour">Behaviour</Link>
            </span>
          }
        />
      ) : (
        !page.isError && <Skeleton variant="tile" />
      )}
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

function AnswerButtons({ onChoice }: { onChoice(choice: BehaviourChoice): void }) {
  return (
    <fieldset className={styles["answers"]} aria-label="Answer">
      <div className={styles["kindButtons"]}>
        {BEHAVIOUR_CHOICES.map((choice, i) => {
          const key = String(i + 1);
          return (
            <Button key={choice} size="lg" aria-keyshortcuts={key} onClick={() => onChoice(choice)}>
              {BEHAVIOUR_LABEL_NAMES[choice]}
              <Kbd>{key}</Kbd>
            </Button>
          );
        })}
        <Button
          size="lg"
          variant="ghost"
          icon="skip"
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
