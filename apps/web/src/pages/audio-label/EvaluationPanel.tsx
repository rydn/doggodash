// Evaluation of the detector against the labelled spans: pick the held-out spans or any spans,
// set the tolerance, and read the per-hour table and the totals. Also exports the selected spans
// as a dataset (labels.csv + WAV clips under the server's data dir).
import {
  AUDIO_EVAL_DEFAULT_TOLERANCE_ABS,
  AUDIO_EVAL_DEFAULT_TOLERANCE_PCT,
  type AudioLabelSpan,
} from "@doggodash/shared/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "../../api/client.js";
import { formatEventTime } from "../events/labels.js";
import { formatClock } from "../timeline/timeline-math.js";
import styles from "./AudioLabel.module.css";
import { formatRatio } from "./label-math.js";
import { audioApi, type EvaluationRequest, evaluationQuery, exportJobQuery } from "./queries.js";

type Mode = "heldOut" | "selected";

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function EvaluationPanel({
  spans,
  cameraNames,
}: {
  spans: readonly AudioLabelSpan[];
  cameraNames: Readonly<Record<string, string>>;
}) {
  const [mode, setMode] = useState<Mode>("heldOut");
  const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
  const [tolerancePct, setTolerancePct] = useState(AUDIO_EVAL_DEFAULT_TOLERANCE_PCT);
  const [toleranceAbs, setToleranceAbs] = useState(AUDIO_EVAL_DEFAULT_TOLERANCE_ABS);
  const [dedupe, setDedupe] = useState(false);

  const selectedIds = spans.filter((s) => chosen.has(s.id)).map((s) => s.id);
  const request: EvaluationRequest | null =
    mode === "heldOut"
      ? { heldOut: true, tolerancePct, toleranceAbs, dedupe }
      : selectedIds.length > 0
        ? { spanIds: selectedIds.join(","), tolerancePct, toleranceAbs, dedupe }
        : null;
  const evaluation = useQuery({
    ...evaluationQuery(request ?? { tolerancePct, toleranceAbs, dedupe }),
    enabled: request !== null && spans.length > 0,
  });

  // Only spans picked one by one are exported, never a held-out span (those are for the
  // evaluation, not training; the server refuses them too). A held-out span can still be
  // selected for the evaluation.
  const heldOutIds = new Set(spans.filter((s) => s.heldOut).map((s) => s.id));
  const exportIds = mode === "selected" ? selectedIds.filter((id) => !heldOutIds.has(id)) : [];
  const heldOutChosen = mode === "selected" ? selectedIds.length - exportIds.length : 0;
  const startExport = useMutation({ mutationFn: (ids: number[]) => audioApi.startExport(ids) });

  const toggle = (id: number) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const name = (cameraId: string) => cameraNames[cameraId] ?? cameraId;
  const data = evaluation.data;

  return (
    <section className={styles["panel"]} aria-label="Evaluation">
      <h2>Evaluation</h2>
      {spans.length === 0 ? (
        <p className={styles["muted"]}>
          No labelled spans yet. Label an hour above and mark it labelled to start.
        </p>
      ) : (
        <>
          <div className={styles["toolbar"]}>
            <label>
              <input
                type="radio"
                name="eval-mode"
                checked={mode === "heldOut"}
                onChange={() => setMode("heldOut")}
              />{" "}
              Held-out spans
            </label>
            <label>
              <input
                type="radio"
                name="eval-mode"
                checked={mode === "selected"}
                onChange={() => setMode("selected")}
              />{" "}
              Selected spans
            </label>
            <label>
              Tolerance %{" "}
              <input
                type="number"
                min={0}
                max={100}
                value={tolerancePct}
                onChange={(e) => setTolerancePct(clampInt(e.target.value, 0, 100, tolerancePct))}
                className={styles["narrow"]}
              />
            </label>
            <label>
              at least{" "}
              <input
                type="number"
                min={0}
                max={1000}
                value={toleranceAbs}
                onChange={(e) => setToleranceAbs(clampInt(e.target.value, 0, 1000, toleranceAbs))}
                className={styles["narrow"]}
                aria-label="Tolerance in episodes"
              />{" "}
              episodes
            </label>
            <label>
              <input
                type="checkbox"
                checked={dedupe}
                onChange={(e) => setDedupe(e.target.checked)}
              />{" "}
              Skip duplicates
            </label>
          </div>

          <table className={styles["table"]}>
            <caption>Labelled spans</caption>
            <thead>
              <tr>
                {mode === "selected" && <th scope="col">Use</th>}
                <th scope="col">Camera</th>
                <th scope="col">Span</th>
                <th scope="col">Episodes</th>
                <th scope="col">Unreviewed</th>
                <th scope="col">Labels</th>
                <th scope="col">State</th>
              </tr>
            </thead>
            <tbody>
              {spans.map((s) => (
                <tr key={s.id}>
                  {mode === "selected" && (
                    <td>
                      <input
                        type="checkbox"
                        checked={chosen.has(s.id)}
                        onChange={() => toggle(s.id)}
                        aria-label={`Use span ${s.id}`}
                      />
                    </td>
                  )}
                  <td>{name(s.cameraId)}</td>
                  <td className={styles["mono"]}>
                    {formatEventTime(s.startMs)} – {formatClock(s.endMs)}
                  </td>
                  <td>{s.counts.episodes}</td>
                  <td>{s.counts.unreviewed}</td>
                  <td>{s.counts.labels}</td>
                  <td>
                    {s.complete ? "Complete" : "In progress"}
                    {s.heldOut && " · held out"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {request === null && <p className={styles["muted"]}>Select the spans to evaluate.</p>}
          {evaluation.isError && (
            <p role="alert" className={styles["error"]}>
              Evaluation failed: {errorMessage(evaluation.error)}
            </p>
          )}
          {data && (
            <>
              <p>
                <strong>
                  {data.totals.hoursWithin} of {data.totals.hours} hours within tolerance
                </strong>
                {" · "}precision {formatRatio(data.totals.precision)} · recall{" "}
                {formatRatio(data.totals.recall)} · F1 {formatRatio(data.totals.f1)} ·{" "}
                {data.totals.matched} matched of {data.totals.manualEpisodes} labelled and{" "}
                {data.totals.detectedEpisodes} detected episodes · barks {data.totals.manualBarks}{" "}
                labelled, {data.totals.detectedBarks} detected
              </p>
              {data.incompleteSpans > 0 && (
                <p className={styles["muted"]}>
                  {data.incompleteSpans} selected span{data.incompleteSpans === 1 ? " is" : "s are"}{" "}
                  not complete and {data.incompleteSpans === 1 ? "was" : "were"} skipped.
                </p>
              )}
              {data.unreviewed > 0 && (
                <p className={styles["muted"]}>
                  {data.unreviewed} unreviewed episode{data.unreviewed === 1 ? "" : "s"} inside the
                  counted spans.
                </p>
              )}
              {data.hours.length === 0 ? (
                <p className={styles["muted"]}>No hour has 30 minutes inside complete spans yet.</p>
              ) : (
                <table className={styles["table"]}>
                  <caption>Per hour</caption>
                  <thead>
                    <tr>
                      <th scope="col">Camera</th>
                      <th scope="col">Hour</th>
                      <th scope="col">Covered</th>
                      <th scope="col">Labelled</th>
                      <th scope="col">Detected</th>
                      <th scope="col">Barks labelled</th>
                      <th scope="col">Barks detected</th>
                      <th scope="col">Within</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.hours.map((h) => (
                      <tr key={`${h.cameraId}-${h.hourStartMs}`}>
                        <td>{name(h.cameraId)}</td>
                        <td className={styles["mono"]}>{formatEventTime(h.hourStartMs)}</td>
                        <td>{Math.round(h.coveredMs / 60_000)} min</td>
                        <td>{h.manualEpisodes}</td>
                        <td>{h.detectedEpisodes}</td>
                        <td>{h.manualBarks}</td>
                        <td>{h.detectedBarks}</td>
                        <td className={h.withinTolerance ? styles["ok"] : styles["error"]}>
                          {h.withinTolerance ? "Yes" : "No"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}

          <div className={styles["toolbar"]}>
            <button
              type="button"
              disabled={exportIds.length === 0 || startExport.isPending}
              onClick={() => startExport.mutate(exportIds)}
            >
              Export dataset ({exportIds.length} span{exportIds.length === 1 ? "" : "s"})
            </button>
            {mode === "heldOut" && (
              <span className={styles["muted"]}>Select spans to export a training dataset.</span>
            )}
            {heldOutChosen > 0 && (
              <span className={styles["muted"]}>
                {heldOutChosen} held-out span{heldOutChosen === 1 ? " is" : "s are"} evaluated but
                never exported.
              </span>
            )}
          </div>
          {startExport.isError && (
            <p role="alert" className={styles["error"]}>
              Export failed: {errorMessage(startExport.error)}
            </p>
          )}
          {startExport.data && <ExportProgress jobId={startExport.data.jobId} />}
        </>
      )}
    </section>
  );
}

function ExportProgress({ jobId }: { jobId: string }) {
  const job = useQuery(exportJobQuery(jobId));
  if (job.isError) {
    return (
      <p role="alert" className={styles["error"]}>
        {errorMessage(job.error)}
      </p>
    );
  }
  const s = job.data;
  if (!s || s.state === "queued" || s.state === "running") {
    return <p className={styles["muted"]}>Exporting…</p>;
  }
  if (s.state === "failed") {
    return (
      <p role="alert" className={styles["error"]}>
        Export failed{s.error ? `: ${s.error}` : "."}
      </p>
    );
  }
  return (
    <p>
      Exported {s.clips ?? 0} clip{s.clips === 1 ? "" : "s"} to{" "}
      <span className={styles["mono"]}>{s.path ?? "the data directory"}</span> on the server.
    </p>
  );
}
