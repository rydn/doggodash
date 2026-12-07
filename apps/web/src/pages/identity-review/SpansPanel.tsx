// Review spans: ground-truth windows. Create one (default: the last 7 days, held out), mark it
// held out or complete, and pick the one the review list shows.
import type { CameraSummary, IdentitySpan } from "@doggodash/shared/api";
import { apiRoutes } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { Button } from "../../components/ui/index.js";
import { formatEventTime } from "../events/labels.js";
import styles from "./IdentityReview.module.css";
import { useCreateSpanMutation, usePatchSpanMutation } from "./queries.js";
import { fromLocalInput, lastDaysSpan, toLocalInput } from "./review-math.js";

export interface SpansPanelProps {
  spans: readonly IdentitySpan[];
  cameras: readonly CameraSummary[];
  selectedId: number | null;
  onSelect(spanId: number): void;
}

export function SpansPanel({ spans, cameras, selectedId, onSelect }: SpansPanelProps) {
  const create = useCreateSpanMutation();
  const patch = usePatchSpanMutation();
  const [init] = useState(() => lastDaysSpan(Date.now(), 7));
  const [camera, setCamera] = useState("");
  const [start, setStart] = useState(() => toLocalInput(init.startMs));
  const [end, setEnd] = useState(() => toLocalInput(init.endMs));
  const [heldOut, setHeldOut] = useState(true);
  const cameraName = (id: string | null) =>
    id === null ? "All cameras" : (cameras.find((c) => c.id === id)?.name ?? id);

  const startMs = fromLocalInput(start);
  const endMs = fromLocalInput(end);
  const valid = startMs !== null && endMs !== null && endMs > startMs;

  // Crop labels already inside a new held-out span stop training the gallery.
  const existing = useQuery({
    queryKey: [...queryKeys.identity.crops(), "in-span", camera, startMs, endMs],
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.identity.crops, {
        query: {
          status: "labelled",
          from: startMs ?? undefined,
          to: endMs ?? undefined,
          cameraId: camera || undefined,
          limit: 1,
        },
        signal,
      }),
    enabled: heldOut && valid,
  });
  const labelsInside = heldOut && (existing.data?.items.length ?? 0) > 0;

  const preset = () => {
    const r = lastDaysSpan(Date.now(), 7);
    setStart(toLocalInput(r.startMs));
    setEnd(toLocalInput(r.endMs));
    setHeldOut(true);
  };

  return (
    <section className={styles["panel"]} aria-label="Review spans">
      <h2>Review spans</h2>
      <form
        className={styles["form"]}
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          create.mutate(
            { cameraId: camera || null, startMs, endMs, heldOut, complete: false, note: null },
            { onSuccess: (span) => onSelect(span.id) },
          );
        }}
      >
        <label>
          Camera
          <select value={camera} onChange={(e) => setCamera(e.target.value)}>
            <option value="">All cameras</option>
            {cameras.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Start
          <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          End
          <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <Button variant="ghost" onClick={preset}>
          Last 7 days
        </Button>
        <label className={styles["check"]}>
          <input type="checkbox" checked={heldOut} onChange={(e) => setHeldOut(e.target.checked)} />
          Held out
        </label>
        <Button type="submit" variant="primary" disabled={!valid || create.isPending}>
          Create span
        </Button>
      </form>
      {!valid && (
        <p className={styles["muted"]}>The end must be after the start (at most 8 days).</p>
      )}
      {labelsInside && (
        <p className={styles["warn"]} role="status">
          Crop labels exist inside this span; once it is held out they no longer train the gallery.
        </p>
      )}
      {create.isError && (
        <p role="alert" className={styles["error"]}>
          Could not create the span: {errorMessage(create.error)}
        </p>
      )}
      {patch.isError && (
        <p role="alert" className={styles["error"]}>
          Could not update the span: {errorMessage(patch.error)}
        </p>
      )}
      {spans.length === 0 ? (
        <p className={styles["muted"]}>
          No spans yet. Create one for a week you can label completely, held out, and keep it out of
          training.
        </p>
      ) : (
        <ul className={styles["spans"]} aria-label="Spans">
          {spans.map((s) => (
            <li key={s.id} className={styles["span"]} aria-current={s.id === selectedId}>
              <span className={styles["spanMain"]}>
                {cameraName(s.cameraId)}: {formatEventTime(s.startMs)} to {formatEventTime(s.endMs)}
                <br />
                <span className={styles["muted"]}>
                  {s.counts.labelled}/{s.counts.tracks} tracks labelled
                  {s.heldOut && ` · ${s.counts.cropLabels} crop labels`}
                </span>
              </span>
              {s.heldOut && <span className={styles["badge"]}>Held out</span>}
              {s.complete && <span className={styles["badge"]}>Complete</span>}
              <span className={styles["spanToggles"]}>
                <label className={styles["check"]}>
                  <input
                    type="checkbox"
                    checked={s.heldOut}
                    disabled={patch.isPending}
                    onChange={(e) =>
                      patch.mutate({ spanId: s.id, patch: { heldOut: e.target.checked } })
                    }
                  />
                  Held out
                </label>
                <label className={styles["check"]}>
                  <input
                    type="checkbox"
                    checked={s.complete}
                    disabled={patch.isPending}
                    onChange={(e) =>
                      patch.mutate({ spanId: s.id, patch: { complete: e.target.checked } })
                    }
                  />
                  Complete
                </label>
              </span>
              <Button
                variant={s.id === selectedId ? "primary" : "secondary"}
                className={styles["spanReview"]}
                aria-pressed={s.id === selectedId}
                onClick={() => onSelect(s.id)}
              >
                Review
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
