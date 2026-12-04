// Recorded footage of one camera: day picker, canvas scrubber over the day (zoom to one hour)
// with the analytics marker lane and the bark lane, player (HLS VOD around the chosen time), +/-10 s, previous /
// next event, speed, and clip export.
import { apiPath, apiRoutes, type BarkKind, type DetectionClass } from "@doggodash/shared/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { cameraQuery } from "../../api/queries.js";
import { BARK_KIND_COLORS, BARK_KIND_LABELS } from "../audio-label/labels.js";
import { CLASS_COLORS, CLASS_LABELS } from "../events/labels.js";
import { PlaybackPlayer, type SeekRequest } from "./PlaybackPlayer.js";
import type { PlaybackStatus } from "./playback-source.js";
import {
  activityLanesQuery,
  barkMarkersQuery,
  clipStatusQuery,
  markersQuery,
  recordingDaysQuery,
  timelineDogsQuery,
  timelineQuery,
} from "./queries.js";
import { Scrubber } from "./Scrubber.js";
import styles from "./Timeline.module.css";
import { type ActivityLane, activityLanes } from "./timeline-activity-math.js";
import { barkKindsPresent, barkSeekMs } from "./timeline-bark-math.js";
import {
  adjacentMarker,
  clipRange,
  formatClock,
  HOUR_MS,
  localDayBounds,
  localDayKey,
  MARKER_CLASS_ORDER,
  markerSeekMs,
  type Span,
  zoomView,
} from "./timeline-math.js";

export const PLAYBACK_RATES = [0.5, 1, 2, 4, 8] as const;

export function TimelinePage({ cameraId, t }: { cameraId: string; t?: number | undefined }) {
  const camera = useQuery(cameraQuery(cameraId));
  const [day, setDay] = useState(() => localDayKey(t ?? Date.now()));
  const bounds = useMemo(() => localDayBounds(day), [day]);
  const timeline = useQuery(timelineQuery(cameraId, bounds));
  const days = useQuery(recordingDaysQuery(cameraId));
  const markers = useQuery(markersQuery(cameraId, bounds));
  const barks = useQuery(barkMarkersQuery(cameraId, bounds));
  const activity = useQuery(activityLanesQuery(cameraId, bounds));
  const dogs = useQuery(timelineDogsQuery());

  const [zoomed, setZoomed] = useState(false);
  const [playheadMs, setPlayheadMs] = useState<number | null>(t ?? null);
  const [seek, setSeek] = useState<SeekRequest | null>(t === undefined ? null : { ms: t, seq: 0 });
  const [status, setStatus] = useState<PlaybackStatus>({ kind: "idle" });
  const [paused, setPaused] = useState(false);
  const [rate, setRate] = useState(1);
  const [markIn, setMarkIn] = useState<number | null>(null);
  const [markOut, setMarkOut] = useState<number | null>(null);

  const view: Span = zoomed
    ? zoomView(bounds, playheadMs ?? bounds.startMs + HOUR_MS / 2, HOUR_MS)
    : bounds;
  const segments = timeline.data?.segments ?? [];
  const gaps = timeline.data?.gaps ?? [];
  const nowMs = Date.now();
  const trackMarkers = markers.data?.tracks ?? [];
  const markerClasses = [...MARKER_CLASS_ORDER]
    .reverse()
    .filter((c) => trackMarkers.some((m) => m.class === c));
  const barkKinds = barkKindsPresent(barks.data?.episodes ?? []);
  const dogLanes = useMemo(
    () => (activity.data ? activityLanes(activity.data, dogs.data?.dogs ?? []) : []),
    [activity.data, dogs.data],
  );
  const prevEvent = adjacentMarker(trackMarkers, playheadMs, -1, bounds, nowMs);
  const nextEvent = adjacentMarker(trackMarkers, playheadMs, 1, bounds, nowMs);

  const goTo = (ms: number) => {
    setPlayheadMs(ms);
    setSeek((prev) => ({ ms, seq: (prev?.seq ?? 0) + 1 }));
  };

  const changeDay = (key: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
    setDay(key);
    setPlayheadMs(null);
    setSeek(null);
    setStatus({ kind: "idle" });
  };

  const range = clipRange(markIn, markOut);
  const createClip = useMutation({
    mutationFn: (r: { fromMs: number; toMs: number }) =>
      apiRequest(apiRoutes.recordings.createClip, { body: { cameraId, ...r } }),
  });

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>{camera.data?.name ?? cameraId} recordings</h1>
        <span className={styles["spacer"]} />
        <Link to="/events" search={{ camera: cameraId }}>
          Events
        </Link>
        <Link to="/camera/$cameraId" params={{ cameraId }}>
          Live view
        </Link>
      </header>

      <div className={styles["toolbar"]}>
        <label>
          Day{" "}
          <input
            type="date"
            value={day}
            max={localDayKey(Date.now())}
            onChange={(e) => changeDay(e.target.value)}
          />
        </label>
        <button type="button" onClick={() => changeDay(shiftDay(day, -1))}>
          Previous day
        </button>
        <button
          type="button"
          onClick={() => changeDay(shiftDay(day, 1))}
          disabled={day >= localDayKey(Date.now())}
        >
          Next day
        </button>
        <button type="button" onClick={() => setZoomed((z) => !z)} aria-pressed={zoomed}>
          {zoomed ? "Show whole day" : "Zoom to 1 hour"}
        </button>
        {days.data && days.data.length > 0 && (
          <span className={styles["muted"]}>
            {days.data.length} day{days.data.length === 1 ? "" : "s"} recorded, from{" "}
            {days.data[0]?.day}
          </span>
        )}
      </div>

      {timeline.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the timeline: {errorMessage(timeline.error)}
        </p>
      )}
      <Scrubber
        view={view}
        segments={segments}
        gaps={gaps}
        playheadMs={playheadMs}
        selection={range.ok ? { startMs: range.fromMs, endMs: range.toMs } : null}
        onSeek={goTo}
        markers={markers.data ?? null}
        nowMs={nowMs}
        onMarker={(block) => goTo(markerSeekMs(block.startMs, bounds))}
        barks={barks.data ?? null}
        onBark={(block) => goTo(barkSeekMs(block.startMs, bounds))}
        activity={activity.data ?? null}
        dogs={dogs.data?.dogs}
        onActivity={(block) => goTo(markerSeekMs(block.startMs, bounds))}
      />
      <Legend classes={markerClasses} barkKinds={barkKinds} dogLanes={dogLanes} />
      {markers.isError && (
        <p className={styles["muted"]}>Events could not be loaded: {errorMessage(markers.error)}</p>
      )}
      {barks.isError && (
        <p className={styles["muted"]}>Barks could not be loaded: {errorMessage(barks.error)}</p>
      )}
      {timeline.isSuccess && segments.length === 0 && (
        <p className={styles["muted"]}>Nothing recorded on this day.</p>
      )}

      <div className={styles["player"]}>
        <PlaybackPlayer
          cameraId={cameraId}
          segments={segments}
          bounds={bounds}
          seek={seek}
          rate={rate}
          paused={paused}
          onTime={setPlayheadMs}
          onStatus={(s) => {
            setStatus(s);
            if (s.kind === "playing") setPaused(false);
            if (s.kind === "paused") setPaused(true);
          }}
          onEnded={(ms) => {
            if (ms < bounds.endMs) goTo(ms);
          }}
        />
        {seek === null && <p className={styles["overlay"]}>Pick a time on the timeline to play.</p>}
        {(status.kind === "nothing" || status.kind === "error") && (
          <p className={styles["overlay"]} role={status.kind === "error" ? "alert" : undefined}>
            {status.message}
          </p>
        )}
      </div>

      <div className={styles["toolbar"]}>
        <span className={styles["clock"]} aria-live="polite">
          {playheadMs === null ? "--:--:--" : formatClock(playheadMs)}
          {status.kind === "loading" && " (loading)"}
        </span>
        <button
          type="button"
          disabled={playheadMs === null}
          onClick={() => playheadMs !== null && goTo(playheadMs - 10_000)}
        >
          -10 s
        </button>
        <button type="button" disabled={seek === null} onClick={() => setPaused((p) => !p)}>
          {paused ? "Play" : "Pause"}
        </button>
        <button
          type="button"
          disabled={playheadMs === null}
          onClick={() => playheadMs !== null && goTo(playheadMs + 10_000)}
        >
          +10 s
        </button>
        <button
          type="button"
          disabled={prevEvent === null}
          onClick={() => prevEvent && goTo(prevEvent.seekMs)}
        >
          Previous event
        </button>
        <button
          type="button"
          disabled={nextEvent === null}
          onClick={() => nextEvent && goTo(nextEvent.seekMs)}
        >
          Next event
        </button>
        <label>
          Speed{" "}
          <select value={rate} onChange={(e) => setRate(Number(e.target.value))}>
            {PLAYBACK_RATES.map((r) => (
              <option key={r} value={r}>
                {r}x
              </option>
            ))}
          </select>
        </label>
      </div>

      <section className={styles["clip"]} aria-label="Export clip">
        <h2>Export clip</h2>
        <div className={styles["toolbar"]}>
          <button
            type="button"
            disabled={playheadMs === null}
            onClick={() => setMarkIn(playheadMs)}
          >
            Mark start
          </button>
          <span className={styles["mono"]}>
            {markIn === null ? "--:--:--" : formatClock(markIn)}
          </span>
          <button
            type="button"
            disabled={playheadMs === null}
            onClick={() => setMarkOut(playheadMs)}
          >
            Mark end
          </button>
          <span className={styles["mono"]}>
            {markOut === null ? "--:--:--" : formatClock(markOut)}
          </span>
          <button
            type="button"
            className="primary"
            disabled={!range.ok || createClip.isPending}
            onClick={() =>
              range.ok && createClip.mutate({ fromMs: range.fromMs, toMs: range.toMs })
            }
          >
            Export
          </button>
        </div>
        {!range.ok && (markIn !== null || markOut !== null) && (
          <p className={styles["muted"]}>{range.reason}</p>
        )}
        {createClip.isError && (
          <p role="alert" className={styles["error"]}>
            Export failed: {errorMessage(createClip.error)}
          </p>
        )}
        {createClip.data && <ClipProgress cameraId={cameraId} clipId={createClip.data.clipId} />}
      </section>
    </div>
  );
}

function shiftDay(day: string, delta: number): string {
  const { startMs } = localDayBounds(day);
  const d = new Date(startMs);
  d.setDate(d.getDate() + delta);
  return localDayKey(d.getTime());
}

/** The "not analysed" hatching of the marker lane, as a CSS swatch. */
const NOT_ANALYSED_SWATCH = {
  background: "repeating-linear-gradient(135deg, var(--text-muted) 0 1px, transparent 1px 5px)",
  border: "1px solid var(--text-muted)",
};

function Legend({
  classes,
  barkKinds,
  dogLanes,
}: {
  classes: readonly DetectionClass[];
  barkKinds: readonly BarkKind[];
  dogLanes: readonly ActivityLane[];
}) {
  return (
    <ul className={styles["legend"]} aria-label="Legend">
      <li>
        <i className={styles["swatchMain"]} /> Recorded
      </li>
      <li>
        <i className={styles["swatchSub"]} /> Recorded while degraded (sub stream)
      </li>
      <li>
        <i className={styles["swatchGap"]} /> Gap
      </li>
      {classes.map((c) => (
        <li key={c}>
          <i style={{ background: CLASS_COLORS[c] }} /> {CLASS_LABELS[c]}
        </li>
      ))}
      <li>
        <i style={NOT_ANALYSED_SWATCH} /> Not analysed
      </li>
      {barkKinds.map((k) => (
        <li key={k}>
          <i style={{ background: BARK_KIND_COLORS[k] }} /> {BARK_KIND_LABELS[k]}
        </li>
      ))}
      <li>
        <i style={NOT_ANALYSED_SWATCH} /> Not listened to (bark lane)
      </li>
      {dogLanes.map((l) => (
        <li key={l.key}>
          <i style={{ background: l.color }} /> {l.label} activity (light: resting, mid: walking,
          dark: running)
        </li>
      ))}
    </ul>
  );
}

function ClipProgress({ cameraId, clipId }: { cameraId: string; clipId: string }) {
  const status = useQuery(clipStatusQuery(cameraId, clipId));
  if (status.isError) {
    return (
      <p role="alert" className={styles["error"]}>
        {errorMessage(status.error)}
      </p>
    );
  }
  const s = status.data;
  if (!s || s.state === "queued" || s.state === "running") {
    return <p className={styles["muted"]}>Preparing clip…</p>;
  }
  if (s.state === "failed") {
    return (
      <p role="alert" className={styles["error"]}>
        Clip export failed{s.error ? `: ${s.error}` : "."}
      </p>
    );
  }
  return (
    <p>
      <a
        href={apiPath(apiRoutes.recordings.clipFile.path, { clipId })}
        download={`${cameraId}-${clipId}.mp4`}
      >
        Download clip
      </a>
      {s.bytes !== undefined && (
        <span className={styles["muted"]}> ({(s.bytes / 1e6).toFixed(1)} MB)</span>
      )}
    </p>
  );
}
