// Recorded footage of one camera: day picker, canvas scrubber over the day (zoom to one hour)
// with the analytics marker lane and the bark lane, player (HLS VOD around the chosen time), +/-10 s, previous /
// next event, speed, and clip export. A band under the segment bar shows each moment's retention
// tier; "This hour" opens a summary of the playhead's hour (HourSheet); tapping a marker or a bark
// also shows its caption under the player (MomentCard).
import {
  apiPath,
  apiRoutes,
  type BarkKind,
  type Behaviour,
  type DetectionClass,
  RETENTION_TIERS,
  type RetentionTier,
} from "@doggodash/shared/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { cameraQuery } from "../../api/queries.js";
import { Button, IconButton, Sheet } from "../../components/ui/index.js";
import { BARK_KIND_COLORS, BARK_KIND_LABELS } from "../audio-label/labels.js";
import { behaviourSegmentsQuery } from "../behaviour/queries.js";
import { CLASS_COLORS, CLASS_LABELS } from "../events/labels.js";
import { TIER_COLORS, TIER_LABELS } from "../storage/tier-style.js";
import { HourSheet } from "./HourSheet.js";
import { type Moment, MomentCard } from "./MomentCard.js";
import { PlaybackPlayer, type SeekRequest } from "./PlaybackPlayer.js";
import { usePlaybackAudio } from "./PlayerControls.js";
import type { PlaybackStatus } from "./playback-source.js";
import {
  activityLanesQuery,
  barkMarkersQuery,
  clipStatusQuery,
  markersQuery,
  recordingActivityQuery,
  recordingDaysQuery,
  timelineDogsQuery,
  timelineQuery,
} from "./queries.js";
import { Scrubber } from "./Scrubber.js";
import styles from "./Timeline.module.css";
import { type ActivityLane, activityLanes } from "./timeline-activity-math.js";
import { barkKindsPresent, barkSeekMs } from "./timeline-bark-math.js";
import { BEHAVIOUR_COLORS, BEHAVIOUR_NAMES, behavioursPresent } from "./timeline-behaviour-math.js";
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
import { hourOf } from "./timeline-recording-math.js";

export const PLAYBACK_RATES = [0.5, 1, 2, 4, 8] as const;

/** Phone layout (< 640 px); false where matchMedia is missing (tests). */
function isPhone(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 639px)").matches;
}

export function TimelinePage({ cameraId, t }: { cameraId: string; t?: number | undefined }) {
  const camera = useQuery(cameraQuery(cameraId));
  const [day, setDay] = useState(() => localDayKey(t ?? Date.now()));
  const bounds = useMemo(() => localDayBounds(day), [day]);
  const timeline = useQuery(timelineQuery(cameraId, bounds));
  const days = useQuery(recordingDaysQuery(cameraId));
  const markers = useQuery(markersQuery(cameraId, bounds));
  const barks = useQuery(barkMarkersQuery(cameraId, bounds));
  const activity = useQuery(activityLanesQuery(cameraId, bounds));
  const behaviourSegments = useQuery(behaviourSegmentsQuery(cameraId, bounds));
  const dogs = useQuery(timelineDogsQuery());

  const [zoomed, setZoomed] = useState(false);
  // Tier band: 5 min buckets over the day, 1 min ones when zoomed to an hour.
  const recording = useQuery(recordingActivityQuery(cameraId, bounds, zoomed ? "1m" : "5m"));
  const [hourOpen, setHourOpen] = useState(false);
  const [moment, setMoment] = useState<Moment | null>(null);
  const [playheadMs, setPlayheadMs] = useState<number | null>(t ?? null);
  // A deep link's t is sought only once the day's segments are loaded: the player reads the
  // segments at seek time, so seeking earlier finds nothing to play and never retries.
  const [seek, setSeek] = useState<SeekRequest | null>(null);
  const appliedT = useRef<number | undefined>(undefined);
  const [status, setStatus] = useState<PlaybackStatus>({ kind: "idle" });
  const [paused, setPaused] = useState(false);
  const [rate, setRate] = useState(1);
  const [markIn, setMarkIn] = useState<number | null>(null);
  const [markOut, setMarkOut] = useState<number | null>(null);
  const audio = usePlaybackAudio();
  const [legendOpen, setLegendOpen] = useState(false);
  const [clipOpen, setClipOpen] = useState(() => !isPhone());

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
  // The behaviour lane shows only on days with a segment (most cameras and days have none).
  const behaviours =
    behaviourSegments.data && behaviourSegments.data.length > 0
      ? behaviourSegments.data
      : undefined;
  const behaviourKinds = behavioursPresent(behaviours ?? []);
  const dogLanes = useMemo(
    () => (activity.data ? activityLanes(activity.data, dogs.data?.dogs ?? []) : []),
    [activity.data, dogs.data],
  );
  const tiersShown = RETENTION_TIERS.filter((tier) =>
    recording.data?.buckets.some((b) => b.tier === tier),
  );
  const prevEvent = adjacentMarker(trackMarkers, playheadMs, -1, bounds, nowMs);
  const nextEvent = adjacentMarker(trackMarkers, playheadMs, 1, bounds, nowMs);

  const goTo = (ms: number) => {
    appliedT.current = t; // the user's own choice wins over a deep link still waiting to load
    setPlayheadMs(ms);
    setSeek((prev) => ({ ms, seq: (prev?.seq ?? 0) + 1 }));
  };

  // Seek to a deep link's t (also a new t while the page stays mounted) once its day is loaded.
  const segmentsReady = timeline.isSuccess;
  useEffect(() => {
    if (t === undefined || appliedT.current === t) return;
    const key = localDayKey(t);
    if (key !== day) {
      setDay(key);
      setPlayheadMs(t);
      return;
    }
    if (!segmentsReady) return;
    appliedT.current = t;
    setPlayheadMs(t);
    setSeek((prev) => ({ ms: t, seq: (prev?.seq ?? 0) + 1 }));
  }, [t, day, segmentsReady]);

  const changeDay = (key: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
    setDay(key);
    setPlayheadMs(null);
    setSeek(null);
    setStatus({ kind: "idle" });
    setMoment(null);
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
        <div className={styles["dayPicker"]}>
          <IconButton
            icon="chevron-left"
            label="Previous day"
            onClick={() => changeDay(shiftDay(day, -1))}
          />
          <label>
            <span className="visually-hidden">Day</span>
            <input
              type="date"
              value={day}
              max={localDayKey(Date.now())}
              onChange={(e) => changeDay(e.target.value)}
            />
          </label>
          <IconButton
            icon="chevron-right"
            label="Next day"
            onClick={() => changeDay(shiftDay(day, 1))}
            disabled={day >= localDayKey(Date.now())}
          />
        </div>
        <button type="button" onClick={() => setZoomed((z) => !z)} aria-pressed={zoomed}>
          {zoomed ? "Show whole day" : "Zoom to 1 hour"}
        </button>
        <IconButton
          icon="list"
          label="Show legend"
          className={styles["phoneOnly"]}
          onClick={() => setLegendOpen(true)}
        />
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
        onMarker={(block) => {
          goTo(markerSeekMs(block.startMs, bounds));
          const id = block.trackIds[0];
          const track = trackMarkers.find((m) => m.id === id);
          if (id === undefined || !track) return;
          setMoment({
            kind: "track",
            id,
            cameraId,
            startMs: track.startMs,
            endMs: track.endMs,
            label: CLASS_LABELS[block.class],
            more: block.trackIds.length - 1,
          });
        }}
        barks={barks.data ?? null}
        onBark={(block) => {
          goTo(barkSeekMs(block.startMs, bounds));
          const id = block.episodeIds[0];
          const episode = barks.data?.episodes.find((e) => e.id === id);
          if (id === undefined || !episode) return;
          setMoment({
            kind: "bark",
            id,
            cameraId,
            startMs: episode.startMs,
            endMs: episode.endMs,
            label: BARK_KIND_LABELS[block.kind],
            more: block.episodeIds.length - 1,
          });
        }}
        activity={activity.data ?? null}
        dogs={dogs.data?.dogs}
        onActivity={(block) => goTo(markerSeekMs(block.startMs, bounds))}
        behaviours={behaviours}
        onBehaviour={(block) => goTo(markerSeekMs(block.startMs, bounds))}
        recording={recording.data ?? null}
      />
      <div className={styles["legendInline"]}>
        <Legend
          classes={markerClasses}
          barkKinds={barkKinds}
          dogLanes={dogLanes}
          behaviours={behaviourKinds}
          tiers={tiersShown}
        />
      </div>
      <Sheet open={legendOpen} onClose={() => setLegendOpen(false)} title="Legend">
        <Legend
          classes={markerClasses}
          barkKinds={barkKinds}
          dogLanes={dogLanes}
          behaviours={behaviourKinds}
          tiers={tiersShown}
        />
      </Sheet>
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
          controls
          muted={audio.muted}
          volume={audio.volume}
          onMutedChange={audio.setMuted}
          onVolumeChange={audio.setVolume}
          wallMs={playheadMs}
          onTogglePause={() => setPaused((p) => !p)}
          onStep={(d) => playheadMs !== null && goTo(playheadMs + d)}
          onRateChange={setRate}
          rates={PLAYBACK_RATES}
        />
        {seek === null && <p className={styles["overlay"]}>Pick a time on the timeline to play.</p>}
        {(status.kind === "nothing" || status.kind === "error") && (
          <p className={styles["overlay"]} role={status.kind === "error" ? "alert" : undefined}>
            {status.message}
          </p>
        )}
      </div>
      {moment && (
        <MomentCard
          key={`${moment.kind}:${moment.id}`}
          moment={moment}
          onClose={() => setMoment(null)}
        />
      )}

      <div className={styles["toolbar"]}>
        <span className={`${styles["clock"]} ${styles["desktopOnly"]}`} aria-live="polite">
          {playheadMs === null ? "--:--:--" : formatClock(playheadMs)}
          {status.kind === "loading" && " (loading)"}
        </span>
        <button
          type="button"
          className={styles["desktopOnly"]}
          disabled={playheadMs === null}
          onClick={() => playheadMs !== null && goTo(playheadMs - 10_000)}
        >
          -10 s
        </button>
        <button
          type="button"
          className={styles["desktopOnly"]}
          disabled={seek === null}
          onClick={() => setPaused((p) => !p)}
        >
          {paused ? "Play" : "Pause"}
        </button>
        <button
          type="button"
          className={styles["desktopOnly"]}
          disabled={playheadMs === null}
          onClick={() => playheadMs !== null && goTo(playheadMs + 10_000)}
        >
          +10 s
        </button>
        <Button
          icon="chevron-left"
          aria-label="Previous event"
          disabled={prevEvent === null}
          onClick={() => prevEvent && goTo(prevEvent.seekMs)}
        >
          <span className={styles["desktopOnly"]}>Previous event</span>
        </Button>
        <Button
          icon="chevron-right"
          aria-label="Next event"
          disabled={nextEvent === null}
          onClick={() => nextEvent && goTo(nextEvent.seekMs)}
        >
          <span className={styles["desktopOnly"]}>Next event</span>
        </Button>
        <Button icon="clock" onClick={() => setHourOpen(true)}>
          This hour
        </Button>
        <label className={styles["desktopOnly"]}>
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

      {hourOpen && (
        <HourSheet
          cameraId={cameraId}
          hour={hourOf(playheadMs ?? (bounds.endMs > nowMs ? nowMs : bounds.startMs))}
          dogs={dogs.data?.dogs ?? []}
          onClose={() => setHourOpen(false)}
        />
      )}

      <details
        className={styles["clip"]}
        aria-label="Export clip"
        open={clipOpen}
        onToggle={(e) => setClipOpen(e.currentTarget.open)}
      >
        <summary>
          <h2>Export clip</h2>
        </summary>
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
      </details>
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
  behaviours,
  tiers,
}: {
  classes: readonly DetectionClass[];
  barkKinds: readonly BarkKind[];
  dogLanes: readonly ActivityLane[];
  behaviours: readonly Behaviour[];
  tiers: readonly RetentionTier[];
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
      {tiers.map((tier) => (
        <li key={tier}>
          <i style={{ background: TIER_COLORS[tier] }} /> {TIER_LABELS[tier]} footage (tier band,
          hatched while not sorted yet)
        </li>
      ))}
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
      {behaviours.map((b) => (
        <li key={b}>
          <i style={{ background: BEHAVIOUR_COLORS[b] }} /> {BEHAVIOUR_NAMES[b]} (behaviour lane)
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
