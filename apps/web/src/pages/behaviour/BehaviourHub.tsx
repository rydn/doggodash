// Behaviour hub (/behaviour): the model's state, a call to review windows, the evaluation on
// held-out spans (precision, recall and F1 per behaviour against the user's labels) and the
// training export. Scores of held-out windows are never shown anywhere else.
import {
  BEHAVIOURS,
  type BehaviourEvaluation,
  type BehaviourExportResult,
  type BehaviourState,
  type BehaviourStatus,
} from "@doggodash/shared/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { errorMessage } from "../../api/client.js";
import { Button, Card, CardHeader, Chip, type ChipTone, Icon } from "../../components/ui/index.js";
import { formatDateTime } from "../storage/format.js";
import styles from "./Behaviour.module.css";
import { BEHAVIOUR_LABEL_NAMES } from "./behaviour-queue.js";
import { behaviourEvaluationQuery, behaviourStatusQuery, exportBehaviour } from "./queries.js";

export const BEHAVIOUR_STATE_TEXT: Readonly<Record<BehaviourState, string>> = {
  off: "Off",
  no_head: "No behaviour model installed",
  wrong_models: "Model does not match the embedding or pose model",
  ready: "Scoring",
};

const STATE_TONE: Readonly<Record<BehaviourState, ChipTone>> = {
  off: "neutral",
  no_head: "warn",
  wrong_models: "danger",
  ready: "ok",
};

/** "0.82" style metric, or a dash when there is no support. */
export function metricText(value: number | null): string {
  return value === null ? "-" : value.toFixed(2);
}

export function BehaviourHub() {
  const status = useQuery(behaviourStatusQuery());
  const evaluation = useQuery(behaviourEvaluationQuery());

  return (
    <div className={styles["hub"]}>
      <h1>Behaviour</h1>

      <Link to="/behaviour/review" className={styles["cta"]}>
        <Icon name="check" size={24} />
        <span className={styles["ctaText"]}>
          <strong>Review behaviour</strong>
          <span className={styles["muted"]}>
            Label short windows: eating, digging, toileting or something else.
          </span>
        </span>
      </Link>

      <Card aria-labelledby="behaviour-status-title">
        <CardHeader id="behaviour-status-title" title="Model" />
        {status.isError && (
          <p role="alert" className={styles["error"]}>
            Could not load the status: {errorMessage(status.error)}
          </p>
        )}
        {status.data && <StatusFacts status={status.data} />}
      </Card>

      <Card aria-labelledby="behaviour-eval-title">
        <CardHeader id="behaviour-eval-title" title="Evaluation on held-out spans" />
        {evaluation.isError && (
          <p role="alert" className={styles["error"]}>
            Could not load the evaluation: {errorMessage(evaluation.error)}
          </p>
        )}
        {evaluation.data && <EvaluationTable evaluation={evaluation.data} />}
      </Card>

      <ExportCard />
    </div>
  );
}

function StatusFacts({ status }: { status: BehaviourStatus }) {
  return (
    <dl className={styles["facts"]}>
      <dt>State</dt>
      <dd>
        <Chip tone={STATE_TONE[status.state]}>{BEHAVIOUR_STATE_TEXT[status.state]}</Chip>
        {status.reason && <span className={styles["muted"]}> {status.reason}</span>}
      </dd>
      {status.state === "no_head" && (
        <>
          <dt>Next step</dt>
          <dd className={styles["muted"]}>
            The first model is trained from your labels: label windows in the review, then export
            them below and train with tools/behaviour-head.
          </dd>
        </>
      )}
      {status.head && (
        <>
          <dt>Model</dt>
          <dd>
            <code>{status.head.sha256.slice(0, 12)}</code>
            {status.head.trainedOn && `, trained ${status.head.trainedOn}`}
          </dd>
          <dt>Classes</dt>
          <dd>
            {status.head.classes.map((c) => BEHAVIOUR_LABEL_NAMES[c].toLowerCase()).join(", ")}
          </dd>
        </>
      )}
      <dt>Windows scored</dt>
      <dd className="num">{status.windowsPerMin.toFixed(1)} / min</dd>
      <dt>Waiting</dt>
      <dd className="num">{status.backlog}</dd>
      <dt>Samples (24 h)</dt>
      <dd className="num">{status.samples24h}</dd>
    </dl>
  );
}

function EvaluationTable({ evaluation }: { evaluation: BehaviourEvaluation }) {
  if (evaluation.headSha === null) {
    return <p className={styles["muted"]}>No behaviour model to evaluate yet.</p>;
  }
  if (evaluation.windows === 0) {
    return (
      <p className={styles["muted"]}>
        No labelled windows in held-out spans yet. Label windows in the review (held-out ones are
        shown blind) to get numbers here.
      </p>
    );
  }
  const byKind = new Map(evaluation.classes.map((c) => [c.kind, c]));
  return (
    <>
      <table className={styles["table"]} aria-label="Behaviour evaluation">
        <thead>
          <tr>
            <th>Behaviour</th>
            <th>Precision</th>
            <th>Recall</th>
            <th>F1</th>
            <th>Labelled</th>
          </tr>
        </thead>
        <tbody>
          {BEHAVIOURS.map((kind) => {
            const m = byKind.get(kind);
            return (
              <tr key={kind}>
                <th scope="row">{BEHAVIOUR_LABEL_NAMES[kind]}</th>
                <td className="num">{metricText(m?.precision ?? null)}</td>
                <td className="num">{metricText(m?.recall ?? null)}</td>
                <td className="num">{metricText(m?.f1 ?? null)}</td>
                <td className="num">{m?.support ?? 0}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className={styles["muted"]}>
        {evaluation.windows} windows in {evaluation.spans} held-out{" "}
        {evaluation.spans === 1 ? "span" : "spans"}, model{" "}
        <code>{evaluation.headSha.slice(0, 12)}</code>
        {evaluation.computedMs !== null && `, computed ${formatDateTime(evaluation.computedMs)}`}.
      </p>
    </>
  );
}

function ExportCard() {
  const run = useMutation({
    mutationFn: (): Promise<BehaviourExportResult> => exportBehaviour({ includeWeak: true }),
  });
  const r = run.data;
  return (
    <Card aria-labelledby="behaviour-export-title">
      <CardHeader id="behaviour-export-title" title="Training export" />
      <p className={styles["muted"]}>
        Writes the labelled windows to the server's exports folder for the trainer. Windows in
        held-out spans are never exported.
      </p>
      <div>
        <Button onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? "Exporting…" : "Export labelled windows"}
        </Button>
      </div>
      {run.isError && (
        <p role="alert" className={styles["error"]}>
          Export failed: {errorMessage(run.error)}
        </p>
      )}
      {r && (
        <p aria-live="polite">
          Exported <code>{r.name}</code>: {r.windows} windows ({r.userLabels} labelled by you,{" "}
          {r.weakLabels} from captions); {r.heldOutRefused} held-out windows kept back.
        </p>
      )}
    </Card>
  );
}
