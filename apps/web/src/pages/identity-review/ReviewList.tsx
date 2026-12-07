// The review list of one span: one row per dog-group track with its crops and truth buttons.
// Keys: j/k rows, 1..9 dog, 0 not our dog, m mixed, x not a dog, u skip, Backspace clear. In a
// held-out span the model's guess is never shown (blind review). Each track is a card: a
// horizontally scrolling crop strip and large truth buttons (a two-column grid on phones).
import type { CameraSummary, Dog, ReviewItem, TrackCorrectionRequest } from "@doggodash/shared/api";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { Button, cx } from "../../components/ui/index.js";
import { formatEventTime } from "../events/labels.js";
import { formatDuration } from "../storage/format.js";
import styles from "./IdentityReview.module.css";
import { cropImageUrl, reviewQuery, useCorrectionMutation } from "./queries.js";
import {
  clampIndex,
  formatPct,
  identityLook,
  keyDogs,
  reviewKeyAction,
  truthLook,
} from "./review-math.js";

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName))
  );
}

function sameTruth(item: ReviewItem, c: TrackCorrectionRequest): boolean {
  return item.truth?.kind === c.kind && (item.truth.dogId ?? undefined) === c.dogId;
}

export function ReviewList({
  spanId,
  dogs,
  cameras,
}: {
  spanId: number;
  dogs: readonly Dog[];
  cameras: readonly CameraSummary[];
}) {
  const review = useInfiniteQuery(reviewQuery(spanId));
  const correct = useCorrectionMutation();
  const [focus, setFocus] = useState(0);
  const [toast, setToast] = useState("");
  const items = useMemo(() => {
    const seen = new Set<number>();
    const out: ReviewItem[] = [];
    for (const page of review.data?.pages ?? []) {
      for (const it of page.items) {
        if (seen.has(it.trackId)) continue;
        seen.add(it.trackId);
        out.push(it);
      }
    }
    return out;
  }, [review.data]);
  const first = review.data?.pages[0];
  const blind = first?.heldOut ?? false;
  const choices = keyDogs(dogs);
  const rowRefs = useRef(new Map<number, HTMLLIElement>());
  const sectionRef = useRef<HTMLElement>(null);
  // On a phone the list sits below the spans: bring it into view when a span is picked.
  useEffect(() => {
    sectionRef.current?.scrollIntoView?.({ block: "start" });
  }, []);

  const write = (item: ReviewItem, correction: TrackCorrectionRequest | null) => {
    correct.mutate(
      { trackId: item.trackId, correction },
      {
        onSuccess: () => setToast(correction === null ? "Label cleared" : "Saved"),
        onError: (e) => setToast(`Could not save: ${errorMessage(e)}`),
      },
    );
  };

  const move = (delta: number) => {
    const next = clampIndex(focus, delta, items.length);
    setFocus(next);
    const row = items[next];
    if (row) rowRefs.current.get(row.trackId)?.scrollIntoView?.({ block: "nearest" });
  };

  // Stable handler reading the latest state through a ref.
  const latest = useRef({ items, focus, dogs, write, move });
  latest.current = { items, focus, dogs, write, move };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      const { items: rows, focus: at, dogs: ds, write: w, move: mv } = latest.current;
      const action = reviewKeyAction(e.key, ds);
      if (!action) return;
      const item = rows[at];
      if (action.kind === "move") {
        e.preventDefault();
        mv(action.delta);
      } else if (!item) {
        return;
      } else if (action.kind === "skip") {
        e.preventDefault();
        mv(1);
      } else {
        e.preventDefault();
        w(item, action.kind === "clear" ? null : action.correction);
        if (action.kind === "truth") mv(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const cameraName = (id: string) => cameras.find((c) => c.id === id)?.name ?? id;

  return (
    <section className={styles["panel"]} aria-label="Review tracks" ref={sectionRef}>
      <h2>Review tracks</h2>
      {blind && (
        <p className={styles["muted"]}>
          Held-out span: the model&apos;s guess is hidden. Label what you see.
        </p>
      )}
      {first && (
        <p className={styles["muted"]}>
          {first.counts.labelled} of {first.counts.tracks} tracks labelled
        </p>
      )}
      <p className={cx(styles["help"], styles["desktopOnly"])}>
        <kbd>j</kbd>/<kbd>k</kbd> move, <kbd>1</kbd>-<kbd>9</kbd> dog, <kbd>0</kbd> not our dog,{" "}
        <kbd>m</kbd> mixed, <kbd>x</kbd> not a dog, <kbd>u</kbd> skip, <kbd>Backspace</kbd> clear
      </p>
      <p className={styles["toast"]} role="status" aria-live="polite">
        {toast}
      </p>
      {review.isPending && <p className={styles["muted"]}>Loading tracks…</p>}
      {review.isError && !review.isFetchNextPageError && (
        <p role="alert" className={styles["error"]}>
          Could not load the review list: {errorMessage(review.error)}
        </p>
      )}
      {review.isSuccess && items.length === 0 && (
        <p className={styles["muted"]}>No dog tracks start inside this span.</p>
      )}
      <ul className={styles["rows"]} aria-label="Tracks to review">
        {items.map((item, i) => (
          <li
            key={item.trackId}
            ref={(el) => {
              if (el) rowRefs.current.set(item.trackId, el);
              else rowRefs.current.delete(item.trackId);
            }}
            className={styles["row"]}
            aria-current={i === focus ? "true" : undefined}
            onFocusCapture={() => setFocus(i)}
          >
            <div className={styles["rowHead"]}>
              <strong>{cameraName(item.cameraId)}</strong>
              <time dateTime={new Date(item.startMs).toISOString()}>
                {formatEventTime(item.startMs)}
              </time>
              <span className={styles["muted"]}>
                {item.endMs === null ? "ongoing" : formatDuration(item.endMs - item.startMs)}
              </span>
              <Link
                to="/events"
                search={{ track: item.trackId, ...(blind && { blind: true as const }) }}
                aria-label={`Play clip of track ${item.trackId}`}
                className={styles["play"]}
              >
                Play clip
              </Link>
              {item.truth && <TruthChip item={item} dogs={dogs} />}
              {!blind && item.prediction && (
                <span className={styles["muted"]}>
                  Model: {identityLook(item.prediction.status, item.prediction.dogId, dogs).text}
                  {item.prediction.confidence !== null &&
                    ` (${formatPct(item.prediction.confidence, 0)})`}
                </span>
              )}
            </div>
            <div className={styles["crops"]}>
              {item.crops.length > 0 ? (
                item.crops.map((id) => (
                  <img
                    key={id}
                    className={styles["crop"]}
                    src={cropImageUrl(id)}
                    alt=""
                    loading="lazy"
                  />
                ))
              ) : item.thumbnailUrl ? (
                <img className={styles["thumb"]} src={item.thumbnailUrl} alt="" loading="lazy" />
              ) : (
                <span className={styles["muted"]}>No crops or thumbnail</span>
              )}
            </div>
            <fieldset className={styles["truth"]} aria-label="Truth">
              {choices.slice(0, 9).map((d, n) => (
                <Button
                  key={d.id}
                  className={styles["truthButton"]}
                  aria-pressed={sameTruth(item, { kind: "dog", dogId: d.id })}
                  onClick={() => write(item, { kind: "dog", dogId: d.id })}
                >
                  <i className={styles["dot"]} style={{ background: d.color }} /> {d.name}{" "}
                  <kbd>{n + 1}</kbd>
                </Button>
              ))}
              <Button
                className={styles["truthButton"]}
                aria-pressed={sameTruth(item, { kind: "not_ours" })}
                onClick={() => write(item, { kind: "not_ours" })}
              >
                Not our dog <kbd>0</kbd>
              </Button>
              <Button
                className={styles["truthButton"]}
                aria-pressed={sameTruth(item, { kind: "mixed" })}
                onClick={() => write(item, { kind: "mixed" })}
              >
                Mixed <kbd>m</kbd>
              </Button>
              <Button
                className={styles["truthButton"]}
                aria-pressed={sameTruth(item, { kind: "not_a_dog" })}
                onClick={() => write(item, { kind: "not_a_dog" })}
              >
                Not a dog <kbd>x</kbd>
              </Button>
              <Button variant="ghost" className={styles["truthButton"]} onClick={() => move(1)}>
                Skip <kbd>u</kbd>
              </Button>
              <Button
                variant="ghost"
                className={styles["truthButton"]}
                disabled={!item.truth}
                onClick={() => write(item, null)}
              >
                Clear
              </Button>
            </fieldset>
          </li>
        ))}
      </ul>
      {review.hasNextPage && (
        <div className={styles["more"]}>
          <Button onClick={() => void review.fetchNextPage()} disabled={review.isFetchingNextPage}>
            {review.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      {review.isFetchNextPageError && (
        <p role="alert" className={styles["error"]}>
          {errorMessage(review.error)}
        </p>
      )}
    </section>
  );
}

function TruthChip({ item, dogs }: { item: ReviewItem; dogs: readonly Dog[] }) {
  if (!item.truth) return null;
  const look = truthLook(item.truth, dogs);
  return (
    <span className={styles["chip"]}>
      Truth: <i className={styles["dot"]} style={{ background: look.color }} />
      {look.text}
    </span>
  );
}
