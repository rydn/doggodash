// Evaluation of the automatic identity against the spans' truth: headline accuracy against the
// target, per dog recall and precision, the confusion table, splits by lighting and embedding
// count, and the exclusions. Also exports the (non-held-out) spans as a dataset.
import type { Dog, EvaluationClass, IdentityEvaluation, IdentitySpan } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "../../api/client.js";
import { Button } from "../../components/ui/index.js";
import styles from "./IdentityReview.module.css";
import { type EvaluationSelection, evaluationQuery, useExportMutation } from "./queries.js";
import { formatPct } from "./review-math.js";

type Mode = "heldOut" | "selected";

function className(c: EvaluationClass, dogs: readonly Dog[]): string {
  if (c === "not_ours") return "Not our dog";
  if (c === "unknown") return "Unknown";
  return dogs.find((d) => d.id === c)?.name ?? `Dog #${c}`;
}

export function EvaluationPanel({
  spans,
  dogs,
}: {
  spans: readonly IdentitySpan[];
  dogs: readonly Dog[];
}) {
  const [mode, setMode] = useState<Mode>("heldOut");
  const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
  const exportDataset = useExportMutation();

  const selectedSpans = spans.filter((s) => chosen.has(s.id));
  const selection: EvaluationSelection | null =
    mode === "heldOut"
      ? { heldOut: true }
      : selectedSpans.length > 0
        ? { spanIds: selectedSpans.map((s) => s.id) }
        : null;
  const evaluation = useQuery({
    ...evaluationQuery(selection ?? { spanIds: [] }),
    enabled: selection !== null,
  });
  // Held-out spans never leave the machine as a dataset: export only the others.
  const exportable =
    mode === "selected" && selectedSpans.length > 0 && selectedSpans.every((s) => !s.heldOut);

  const toggle = (id: number) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <section className={styles["panel"]} aria-label="Evaluation">
      <h2>Evaluation</h2>
      <div className={styles["form"]}>
        <label className={styles["check"]}>
          <input
            type="radio"
            name="eval-mode"
            checked={mode === "heldOut"}
            onChange={() => setMode("heldOut")}
          />
          All held-out spans
        </label>
        <label className={styles["check"]}>
          <input
            type="radio"
            name="eval-mode"
            checked={mode === "selected"}
            onChange={() => setMode("selected")}
          />
          Selected spans
        </label>
      </div>
      {mode === "selected" && (
        <ul className={styles["spans"]} aria-label="Spans to evaluate">
          {spans.length === 0 && <li className={styles["muted"]}>No spans yet.</li>}
          {spans.map((s) => (
            <li key={s.id}>
              <label className={styles["check"]}>
                <input type="checkbox" checked={chosen.has(s.id)} onChange={() => toggle(s.id)} />
                Span {s.id}
                {s.heldOut ? " (held out)" : ""} · {s.counts.labelled}/{s.counts.tracks} labelled
              </label>
            </li>
          ))}
        </ul>
      )}
      {selection === null && (
        <p className={styles["muted"]}>Select at least one span to evaluate.</p>
      )}
      {evaluation.isFetching && selection !== null && !evaluation.data && (
        <p className={styles["muted"]}>Evaluating…</p>
      )}
      {evaluation.isError && (
        <p role="alert" className={styles["error"]}>
          Could not evaluate: {errorMessage(evaluation.error)}
        </p>
      )}
      {selection !== null && evaluation.data && (
        <EvaluationResult evaluation={evaluation.data} dogs={dogs} />
      )}
      <div className={styles["form"]}>
        <Button
          disabled={!exportable || exportDataset.isPending}
          onClick={() => exportDataset.mutate(selectedSpans.map((s) => s.id))}
        >
          Export dataset
        </Button>
        <span className={styles["muted"]}>
          {mode === "heldOut"
            ? "Held-out spans cannot be exported."
            : selectedSpans.some((s) => s.heldOut)
              ? "Deselect the held-out spans to export."
              : "Exports the selected spans' crops and labels."}
        </span>
      </div>
      {exportDataset.isSuccess && (
        <p role="status" className={styles["ok"]}>
          Exported {exportDataset.data.crops} crops ({exportDataset.data.labelled} labelled) to{" "}
          {exportDataset.data.path}.
        </p>
      )}
      {exportDataset.isError && (
        <p role="alert" className={styles["error"]}>
          Could not export: {errorMessage(exportDataset.error)}
        </p>
      )}
    </section>
  );
}

function EvaluationResult({
  evaluation: ev,
  dogs,
}: {
  evaluation: IdentityEvaluation;
  dogs: readonly Dog[];
}) {
  const below = ev.accuracy !== null && ev.accuracy < ev.target;
  return (
    <>
      <div className={styles["numbers"]}>
        <div className={styles["stat"]}>
          <strong>{formatPct(ev.accuracy)}</strong>
          <span>accuracy (target {formatPct(ev.target, 0)})</span>
        </div>
        <div className={styles["stat"]}>
          <strong>{ev.n}</strong>
          <span>tracks scored</span>
        </div>
        <div className={styles["stat"]}>
          <strong>{formatPct(ev.coverage)}</strong>
          <span>coverage</span>
        </div>
        <div className={styles["stat"]}>
          <strong>{formatPct(ev.accuracyIdentified)}</strong>
          <span>accuracy on identified</span>
        </div>
        <div className={styles["stat"]}>
          <strong>
            <span className={styles["badge"]} data-pass={ev.n === 0 ? "n/a" : String(ev.pass)}>
              {ev.n === 0 ? "No data" : ev.pass ? "PASS" : "FAIL"}
            </span>
          </strong>
          <span>gallery rev {ev.galleryRev}</span>
        </div>
      </div>
      {below && (
        <p className={styles["warn"]}>
          Below the target. If it stays there, fall back to collars (a tag the camera can read).
        </p>
      )}
      <p className={styles["muted"]}>
        Excluded: {ev.excluded.mixed} mixed, {ev.excluded.notADog} not a dog,{" "}
        {ev.excluded.unlabelled} unlabelled. Thresholds: score {ev.thresholds.minScore}, margin{" "}
        {ev.thresholds.minMargin}, votes {ev.thresholds.minVotes}, share {ev.thresholds.minShare}.
      </p>

      <h3>Per dog</h3>
      <div className={styles["tableScroll"]}>
        <table className={styles["table"]}>
          <thead>
            <tr>
              <th scope="col">Dog</th>
              <th scope="col">Tracks</th>
              <th scope="col">Recall</th>
              <th scope="col">Precision</th>
            </tr>
          </thead>
          <tbody>
            {ev.perClass.map((c) => (
              <tr key={c.class}>
                <th scope="row">{className(c.class, dogs)}</th>
                <td>{c.support}</td>
                <td>{formatPct(c.recall)}</td>
                <td>{formatPct(c.precision)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Confusion (truth down, predicted across)</h3>
      <div className={styles["tableScroll"]}>
        <table className={styles["table"]}>
          <thead>
            <tr>
              <th scope="col">Truth</th>
              {ev.confusion.labels.map((l) => (
                <th key={l} scope="col">
                  {className(l, dogs)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ev.confusion.matrix.map((row, i) => {
              const label = ev.confusion.labels[i];
              return (
                <tr key={label ?? i}>
                  <th scope="row">{label === undefined ? "" : className(label, dogs)}</th>
                  {row.map((n, j) => (
                    <td key={ev.confusion.labels[j] ?? j}>{n}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h3>Day versus infrared</h3>
      <div className={styles["tableScroll"]}>
        <table className={styles["table"]}>
          <thead>
            <tr>
              <th scope="col">Lighting</th>
              <th scope="col">Tracks</th>
              <th scope="col">Accuracy</th>
            </tr>
          </thead>
          <tbody>
            {ev.byLighting.map((l) => (
              <tr key={l.lighting}>
                <th scope="row">
                  {l.lighting === "ir" ? "Infrared" : l.lighting === "day" ? "Day" : "No crops"}
                </th>
                <td>{l.n}</td>
                <td>{formatPct(l.accuracy)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>By number of crops</h3>
      <div className={styles["tableScroll"]}>
        <table className={styles["table"]}>
          <thead>
            <tr>
              <th scope="col">Crops</th>
              <th scope="col">Tracks</th>
              <th scope="col">Accuracy</th>
            </tr>
          </thead>
          <tbody>
            {ev.byEmbeddings.map((b) => (
              <tr key={b.bucket}>
                <th scope="row">{b.bucket}</th>
                <td>{b.n}</td>
                <td>{formatPct(b.accuracy)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
