// The timeline's "This hour" sheet: what happened on this camera in one local clock hour, from
// GET /api/summaries/window (recording facts, dogs, people, barks, behaviours, notable captions)
// and the hour's recording activity (how long its footage is kept). Previous / next hour arrows.
// The server applies the rules: barks follow the stats counting rule and are never filtered,
// held-out dogs come as key -2 (shown as "A dog (blind review)", never named) and held-out
// captions never arrive. Captions are annotations: model, prompt version and "can be wrong".
import type { CaptionHit, Dog, WindowSummary } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { errorMessage } from "../../api/client.js";
import { captionSourceLabel } from "../../components/captions/caption-math.js";
import { IconButton, Sheet } from "../../components/ui/index.js";
import { formatAbsolute } from "../../components/ui/time.js";
import { BARK_KIND_LABELS } from "../audio-label/labels.js";
import { formatDuration } from "../storage/format.js";
import { recordingActivityQuery, windowSummaryQuery } from "./queries.js";
import styles from "./Timeline.module.css";
import { BEHAVIOUR_NAMES } from "./timeline-behaviour-math.js";
import { formatClock, type Span } from "./timeline-math.js";
import { dogKeyLabel, keptLine, recordingFactsLine, shiftHour } from "./timeline-recording-math.js";

export interface HourSheetProps {
  cameraId: string;
  /** The hour first shown (the playhead's). */
  hour: Span;
  dogs: readonly Dog[];
  onClose(): void;
}

export function HourSheet({ cameraId, hour: initial, dogs, onClose }: HourSheetProps) {
  const [hour, setHour] = useState(initial);
  const summary = useQuery(windowSummaryQuery(cameraId, hour));
  const recording = useQuery(recordingActivityQuery(cameraId, hour, "1h"));
  const nowMs = Date.now();
  const kept = recording.data ? keptLine(recording.data.buckets, nowMs) : null;

  return (
    <Sheet
      open
      onClose={onClose}
      title={`${formatClock(hour.startMs)} to ${formatClock(hour.endMs)}`}
    >
      <div className={styles["hourSheet"]}>
        <div className={styles["hourNav"]}>
          <IconButton
            icon="chevron-left"
            label="Previous hour"
            onClick={() => setHour((h) => shiftHour(h, -1))}
          />
          <span>{formatAbsolute(hour.startMs, nowMs)}</span>
          <IconButton
            icon="chevron-right"
            label="Next hour"
            disabled={hour.endMs > nowMs}
            onClick={() => setHour((h) => shiftHour(h, 1))}
          />
        </div>
        {summary.isPending && <p className={styles["muted"]}>Loading this hour…</p>}
        {summary.isError && (
          <p role="alert" className={styles["error"]}>
            Could not load this hour: {errorMessage(summary.error)}
          </p>
        )}
        {summary.data && <HourDetail summary={summary.data} dogs={dogs} kept={kept} />}
      </div>
    </Sheet>
  );
}

function HourDetail({
  summary,
  dogs,
  kept,
}: {
  summary: WindowSummary;
  dogs: readonly Dog[];
  kept: string | null;
}) {
  const dogName = (id: number | null) => dogKeyLabel(id ?? -1, dogs);
  const { recording, barks } = summary;
  return (
    <>
      <p>{recordingFactsLine(recording)}.</p>
      {recording.unsummarisedMs > 0 && (
        <p className={styles["muted"]}>
          {formatDuration(recording.unsummarisedMs)} not sorted yet.
        </p>
      )}
      {kept && <p className={styles["muted"]}>{kept}.</p>}

      <h3>Dogs</h3>
      {summary.dogs.length === 0 ? (
        <p className={styles["muted"]}>No dogs seen.</p>
      ) : (
        <ul className={styles["hourList"]}>
          {summary.dogs.map((d) => (
            <li key={d.dogKey}>
              {dogKeyLabel(d.dogKey, dogs)}: {formatDuration(d.visibleMs)} in view,{" "}
              {formatClock(d.firstMs)} to {formatClock(d.lastMs)}
            </li>
          ))}
        </ul>
      )}
      {(summary.people.visibleMs > 0 || summary.otherAnimals.visibleMs > 0) && (
        <ul className={styles["hourList"]}>
          {summary.people.visibleMs > 0 && (
            <li>
              People: {formatDuration(summary.people.visibleMs)} ({summary.people.tracks}{" "}
              {summary.people.tracks === 1 ? "track" : "tracks"})
            </li>
          )}
          {summary.otherAnimals.visibleMs > 0 && (
            <li>Other animals: {formatDuration(summary.otherAnimals.visibleMs)}</li>
          )}
        </ul>
      )}

      <h3>Barks</h3>
      {barks.episodes === 0 ? (
        <p className={styles["muted"]}>No barks.</p>
      ) : (
        <>
          <p>
            {barks.episodes} {barks.episodes === 1 ? "episode" : "episodes"},{" "}
            {formatDuration(barks.totalMs)} in all.
          </p>
          <ul className={styles["hourList"]}>
            {barks.longest.map((b) => (
              <li key={b.episodeId}>
                <Link to="/events" search={{ tab: "barks", episode: b.episodeId }}>
                  {BARK_KIND_LABELS[b.kind]} at {formatClock(b.startMs)},{" "}
                  {formatDuration(b.durationMs)}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}

      {summary.behaviours.length > 0 && (
        <>
          <h3>Behaviours</h3>
          <ul className={styles["hourList"]}>
            {summary.behaviours.map((b) => (
              <li key={`${b.dogId ?? "unknown"}/${b.kind}`}>
                {BEHAVIOUR_NAMES[b.kind]}, {dogName(b.dogId)}: {b.count}{" "}
                {b.count === 1 ? "time" : "times"}, {formatDuration(b.totalMs)}
              </li>
            ))}
          </ul>
        </>
      )}

      {summary.captions.length > 0 && (
        <>
          <h3>Auto captions</h3>
          <ul className={styles["hourList"]}>
            {summary.captions.map((c) => (
              <HourCaption key={c.id} caption={c} />
            ))}
          </ul>
          {summary.captionCount > summary.captions.length && (
            <p className={styles["muted"]}>
              {summary.captionCount - summary.captions.length} more in this hour.
            </p>
          )}
          <p className={styles["muted"]}>Automatic captions can be wrong.</p>
        </>
      )}
    </>
  );
}

function HourCaption({ caption: c }: { caption: CaptionHit }) {
  const search =
    c.subjectKind === "track"
      ? { track: c.subjectId }
      : { tab: "barks" as const, episode: c.subjectId };
  return (
    <li>
      <Link to="/events" search={search}>
        {formatClock(c.startMs)}
      </Link>{" "}
      <span className={styles["captionText"]}>{c.text}</span>{" "}
      <small className={styles["muted"]}>
        ({captionSourceLabel(c)}, prompt v{c.promptVersion})
      </small>
    </li>
  );
}
