// Detail drawer of one event (track): thumbnail, play link, timing, scores, zones visited and
// whether recordings still cover it. Escape or the close button closes it.
import { TRACK_PLAY_PREROLL_MS, type TrackDetail } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { errorMessage } from "../../api/client.js";
import { ptzStateQuery } from "../../api/queries.js";
import { formatDuration } from "../storage/format.js";
import { formatClock } from "../timeline/timeline-math.js";
import styles from "./Events.module.css";
import { IdentityBlock } from "./IdentityBlock.js";
import {
  CLASS_COLORS,
  CLASS_LABELS,
  END_REASON_LABELS,
  formatEventTime,
  trackDurationMs,
} from "./labels.js";
import { trackQuery } from "./queries.js";

export interface EventDrawerProps {
  trackId: number;
  cameraName(cameraId: string): string;
  /** Opened from the blind identity review: the model's identity guesses stay hidden. */
  blind?: boolean;
  onClose(): void;
}

export function EventDrawer({ trackId, cameraName, blind = false, onClose }: EventDrawerProps) {
  const track = useQuery(trackQuery(trackId));
  const closeRef = useRef<HTMLButtonElement>(null);

  // Mounted per track (keyed by the page), so this runs once per opened event.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const t = track.data;
  return (
    <aside className={styles["drawer"]} role="dialog" aria-label="Event details">
      <header className={styles["drawerHeader"]}>
        <h2>{t ? `${CLASS_LABELS[t.class]} · ${cameraName(t.cameraId)}` : "Event"}</h2>
        <button type="button" ref={closeRef} onClick={onClose}>
          Close
        </button>
      </header>
      {track.isPending && <p className={styles["muted"]}>Loading event…</p>}
      {track.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the event: {errorMessage(track.error)}
        </p>
      )}
      {t && <EventDetail track={t} cameraName={cameraName(t.cameraId)} blind={blind} />}
    </aside>
  );
}

function percent(score: number): string {
  return `${Math.round(score * 100)} %`;
}

function EventDetail({
  track,
  cameraName,
  blind,
}: {
  track: TrackDetail;
  cameraName: string;
  blind: boolean;
}) {
  const ptz = useQuery({ ...ptzStateQuery(track.cameraId), enabled: track.presetId !== null });
  const preset = ptz.data?.presets.find((p) => p.id === track.presetId);
  const label = `${CLASS_LABELS[track.class]} at ${formatEventTime(track.startMs)}`;

  return (
    <>
      {track.thumbnailUrl ? (
        <img className={styles["bigThumb"]} src={track.thumbnailUrl} alt={label} />
      ) : (
        <div className={styles["bigThumb"]}>
          <span className={styles["noThumb"]}>
            {track.thumbState === "pending" ? "Thumbnail pending" : "No thumbnail"}
          </span>
        </div>
      )}
      <div className={styles["actions"]}>
        <Link
          to="/timeline/$cameraId"
          params={{ cameraId: track.cameraId }}
          search={{ t: track.startMs - TRACK_PLAY_PREROLL_MS }}
        >
          Play from {formatClock(track.startMs - TRACK_PLAY_PREROLL_MS)}
        </Link>
      </div>
      {track.segments.length === 0 && (
        <p className={styles["muted"]}>
          No recording covers this event any more (retention may have deleted it).
        </p>
      )}
      <IdentityBlock track={track} blind={blind} />
      <dl className={styles["facts"]}>
        <dt>Class</dt>
        <dd>
          <span className={styles["chip"]}>
            <i className={styles["dot"]} style={{ background: CLASS_COLORS[track.class] }} />
            {CLASS_LABELS[track.class]}
          </span>
        </dd>
        <dt>Camera</dt>
        <dd>{cameraName}</dd>
        <dt>Started</dt>
        <dd>{formatEventTime(track.startMs)}</dd>
        <dt>Ended</dt>
        <dd>
          {track.endMs === null
            ? `Still in view (last seen ${formatClock(track.lastSeenMs)})`
            : formatEventTime(track.endMs)}
        </dd>
        <dt>Length</dt>
        <dd>{formatDuration(trackDurationMs(track))}</dd>
        <dt>Moving / still</dt>
        <dd>
          {formatDuration(track.movingMs)} / {formatDuration(track.stationaryMs)}
        </dd>
        <dt>Confidence</dt>
        <dd>
          best {percent(track.maxScore)}
          {track.medianScore !== null && `, median ${percent(track.medianScore)}`}
        </dd>
        {track.endReason !== null && (
          <>
            <dt>Ended because</dt>
            <dd>{END_REASON_LABELS[track.endReason]}</dd>
          </>
        )}
        <dt>Preset</dt>
        <dd>
          {track.presetId === null
            ? "None (off preset or no PTZ)"
            : (preset?.name ?? `#${track.presetId}`)}
        </dd>
        <dt>Positions</dt>
        <dd>
          {track.sampleCount}
          {track.sampleCount > 0 && track.samples.length === 0 && " (details expired)"}
        </dd>
      </dl>
      <h3>Zones</h3>
      {track.zones.length === 0 ? (
        <p className={styles["muted"]}>No zones entered.</p>
      ) : (
        <ul className={styles["zones"]}>
          {track.zones.map((z) => (
            <li key={`${z.zoneId}-${z.enterMs}`}>
              {z.name}: {formatClock(z.enterMs)} to{" "}
              {z.exitMs === null ? "still inside" : formatClock(z.exitMs)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
