// Detail drawer of one bark episode: the clip window played from the continuous recordings, a
// score strip per kind with its threshold, attribution with links to the dog tracks, review
// buttons (keys 1-7), "Save clip" through the recordings clip export and how long the footage is
// kept (FootageLine). A Sheet: a bottom sheet on phones, a side drawer from 1024px; Escape, the
// scrim or the close button closes it.
import {
  type AudioLabelKind,
  apiPath,
  apiRoutes,
  BARK_KINDS,
  type BarkEpisodeDetail,
  type KindThresholds,
} from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { apiRequest, errorMessage } from "../../../api/client.js";
import { queryKeys } from "../../../api/keys.js";
import { CaptionBlock } from "../../../components/captions/CaptionBlock.js";
import { FootageLine } from "../../../components/summaries/FootageLine.js";
import { Button, Icon, Sheet } from "../../../components/ui/index.js";
import { labelSpansQuery } from "../../audio-label/queries.js";
import { isEpisodeBlind } from "../../barks/held-out.js";
import { settingsQuery } from "../../settings/index.js";
import { formatDuration } from "../../storage/format.js";
import { PlaybackPlayer, type SeekRequest } from "../../timeline/PlaybackPlayer.js";
import type { PlaybackStatus } from "../../timeline/playback-source.js";
import { clipStatusQuery, timelineQuery } from "../../timeline/queries.js";
import { formatClock, type Span } from "../../timeline/timeline-math.js";
import styles from "../Events.module.css";
import { formatEventTime } from "../labels.js";
import { useFocusSheetClose } from "../sheet-focus.js";
import {
  ATTRIBUTION_LABELS,
  audioLabelText,
  BARK_END_REASON_LABELS,
  barkClipWindow,
  barkPlayMs,
  effectiveThresholds,
  episodeDurationMs,
  KIND_COLORS,
  KIND_LABELS,
  percentText,
  REVIEW_CHOICES,
  REVIEW_LABELS,
  reviewForKey,
  scoreStripPoints,
  thresholdY,
} from "./bark-labels.js";
import { cameraDetectionQuery, episodeQuery, reviewEpisode } from "./queries.js";

export interface BarkDrawerProps {
  episodeId: number;
  cameraName(cameraId: string): string;
  onClose(): void;
}

export function BarkDrawer({ episodeId, cameraName, onClose }: BarkDrawerProps) {
  const episode = useQuery(episodeQuery(episodeId));
  const body = useRef<HTMLDivElement>(null);
  // Mounted per episode (keyed by the list), so this runs once per opened episode.
  useFocusSheetClose(body);

  const ep = episode.data;
  return (
    <Sheet
      open
      onClose={onClose}
      title={ep ? `${KIND_LABELS[ep.kind]} · ${cameraName(ep.cameraId)}` : "Bark"}
      className={styles["drawerSheet"]}
    >
      <div ref={body} className={styles["drawer"]}>
        {episode.isPending && <p className={styles["muted"]}>Loading bark…</p>}
        {episode.isError && (
          <p role="alert" className={styles["error"]}>
            Could not load the bark: {errorMessage(episode.error)}
          </p>
        )}
        {ep && <BarkDetail episode={ep} cameraName={cameraName} />}
      </div>
    </Sheet>
  );
}

/** Keys typed into a form field are not review shortcuts. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
}

function BarkDetail({
  episode: ep,
  cameraName,
}: {
  episode: BarkEpisodeDetail;
  cameraName(cameraId: string): string;
}) {
  const client = useQueryClient();
  const settings = useQuery(settingsQuery());
  const detection = useQuery(cameraDetectionQuery(ep.cameraId));
  const global = settings.data?.analytics.audio.thresholds;
  const thresholds = global
    ? effectiveThresholds(global, detection.data?.overrides.audioThresholds)
    : null;

  const review = useMutation({
    mutationFn: (label: AudioLabelKind) => reviewEpisode(ep, label),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.audio.all() }),
  });
  const canReview = ep.endMs !== null && !review.isPending;

  // Keys 1-7 label the episode, like the labelling page.
  const latest = useRef({ canReview, mutate: review.mutate });
  latest.current = { canReview, mutate: review.mutate };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || isTyping(e.target)) return;
      const label = reviewForKey(e.key);
      if (!label || !latest.current.canReview) return;
      e.preventDefault();
      latest.current.mutate(label);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const clip = barkClipWindow(ep);
  const nowMs = Date.now();
  const current = review.isPending ? review.variables : ep.label?.label;
  // Held-out audio label spans: the caption stays hidden there (blind review), never the bark.
  const labelSpans = useQuery(labelSpansQuery());
  const captionBlind = isEpisodeBlind(ep, labelSpans.isSuccess ? labelSpans.data : undefined);

  return (
    <>
      <ClipPlayer cameraId={ep.cameraId} clip={clip} />
      <div className={styles["actions"]}>
        <Link
          to="/timeline/$cameraId"
          params={{ cameraId: ep.cameraId }}
          search={{ t: barkPlayMs(ep) }}
          className={styles["linkButton"]}
        >
          <Icon name="video" size={18} />
          Open in timeline from {formatClock(barkPlayMs(ep))}
        </Link>
      </div>
      <SaveClip cameraId={ep.cameraId} clip={clip} />
      <FootageLine
        cameraId={ep.cameraId}
        startMs={ep.startMs}
        endMs={ep.endMs}
        className={styles["muted"]}
      />
      <CaptionBlock kind="bark" id={ep.id} blind={captionBlind} />

      <h3>Review</h3>
      <p className={styles["muted"]}>
        {REVIEW_LABELS[ep.review]}
        {ep.label && ` (labelled ${audioLabelText(ep.label.label)})`}
        {ep.endMs === null && ". Review once the episode has ended."}
      </p>
      <fieldset className={styles["reviews"]} aria-label="Review">
        {REVIEW_CHOICES.map((c) => (
          <button
            key={c.label}
            type="button"
            aria-pressed={current === c.label}
            aria-keyshortcuts={c.key}
            disabled={!canReview}
            onClick={() => review.mutate(c.label)}
          >
            <kbd>{c.key}</kbd>
            {c.text}
          </button>
        ))}
      </fieldset>
      {review.isError && (
        <p role="alert" className={styles["error"]}>
          Could not save the review: {errorMessage(review.error)}
        </p>
      )}

      <h3>Scores</h3>
      <ScoreStrips episode={ep} thresholds={thresholds} />

      <dl className={styles["facts"]}>
        <dt>Kind</dt>
        <dd>
          <span className={styles["chip"]}>
            <i className={styles["dot"]} style={{ background: KIND_COLORS[ep.kind] }} />
            {KIND_LABELS[ep.kind]}
          </span>
        </dd>
        <dt>Camera</dt>
        <dd>{cameraName(ep.cameraId)}</dd>
        <dt>Started</dt>
        <dd>{formatEventTime(ep.startMs)}</dd>
        <dt>Ended</dt>
        <dd>{ep.endMs === null ? "Still barking" : formatEventTime(ep.endMs)}</dd>
        <dt>Length</dt>
        <dd>{formatDuration(episodeDurationMs(ep, nowMs))}</dd>
        <dt>Barks</dt>
        <dd>{ep.barkCount ?? "-"}</dd>
        <dt>Confidence</dt>
        <dd>
          {percentText(ep.confidence)}
          {ep.meanScore !== null && `, mean ${percentText(ep.meanScore)}`}
          {ep.peakScore !== null && `, peak ${percentText(ep.peakScore)}`}
        </dd>
        {ep.peakDbfs !== null && (
          <>
            <dt>Loudest</dt>
            <dd>
              {Math.round(ep.peakDbfs)} dBFS
              {ep.peakMs !== null && ` at ${formatClock(ep.peakMs)}`}
            </dd>
          </>
        )}
        {ep.windows !== null && (
          <>
            <dt>Windows</dt>
            <dd>
              {ep.positiveWindows ?? 0} of {ep.windows} over the threshold
            </dd>
          </>
        )}
        {ep.endReason !== null && (
          <>
            <dt>Ended because</dt>
            <dd>{BARK_END_REASON_LABELS[ep.endReason]}</dd>
          </>
        )}
        <dt>Model</dt>
        <dd>
          {ep.tagger}
          {ep.headVersion !== null && `, bark head v${ep.headVersion}`}
        </dd>
        {ep.continuationOfId !== null && (
          <>
            <dt>Continues</dt>
            <dd>
              <Link to="/events" search={{ tab: "barks", episode: ep.continuationOfId }}>
                Episode #{ep.continuationOfId}
              </Link>
            </dd>
          </>
        )}
        {ep.duplicateOfId !== null && (
          <>
            <dt>Same sound as</dt>
            <dd>
              <Link to="/events" search={{ tab: "barks", episode: ep.duplicateOfId }}>
                Episode #{ep.duplicateOfId}
              </Link>{" "}
              (louder on another camera)
            </dd>
          </>
        )}
      </dl>

      <h3>Which dog</h3>
      <Attribution episode={ep} cameraName={cameraName} />
    </>
  );
}

function Attribution({
  episode: ep,
  cameraName,
}: {
  episode: BarkEpisodeDetail;
  cameraName(cameraId: string): string;
}) {
  const others = ep.candidates.filter((c) => c.trackId !== ep.trackId);
  return (
    <>
      <p>
        {ATTRIBUTION_LABELS[ep.attribution]}
        {ep.attributionConfidence !== null && ` (${percentText(ep.attributionConfidence)})`}
        {ep.trackId !== null && (
          <>
            {": "}
            <Link to="/events" search={{ track: ep.trackId }}>
              Dog track #{ep.trackId}
            </Link>
          </>
        )}
      </p>
      {others.length > 0 && (
        <ul className={styles["zones"]} aria-label="Other dog tracks then">
          {others.map((c) => (
            <li key={c.trackId}>
              <Link to="/events" search={{ track: c.trackId }}>
                Dog track #{c.trackId}
              </Link>{" "}
              on {cameraName(c.cameraId)}, {percentText(c.overlap)} overlap
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const STRIP_W = 300;
const STRIP_H = 32;

function ScoreStrips({
  episode: ep,
  thresholds,
}: {
  episode: BarkEpisodeDetail;
  thresholds: KindThresholds | null;
}) {
  const scores = ep.scores;
  if (!scores || scores.bark.length === 0) {
    return <p className={styles["muted"]}>Scores appear once the episode has ended.</p>;
  }
  return (
    <ul className={styles["strips"]} aria-label="Scores per kind">
      {BARK_KINDS.map((kind) => {
        const threshold = thresholds?.[kind];
        const peak = ep.peaks?.[kind] ?? null;
        const label = `${KIND_LABELS[kind]} scores, peak ${percentText(peak)}${
          threshold === undefined ? "" : `, threshold ${percentText(threshold)}`
        }`;
        return (
          <li key={kind} className={styles["strip"]}>
            <span>{KIND_LABELS[kind]}</span>
            <svg
              role="img"
              aria-label={label}
              viewBox={`0 0 ${STRIP_W} ${STRIP_H}`}
              preserveAspectRatio="none"
            >
              <polyline
                points={scoreStripPoints(scores[kind], STRIP_W, STRIP_H)}
                fill="none"
                stroke={KIND_COLORS[kind]}
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
              {threshold !== undefined && (
                <line
                  data-threshold={threshold}
                  x1={0}
                  x2={STRIP_W}
                  y1={thresholdY(threshold, STRIP_H)}
                  y2={thresholdY(threshold, STRIP_H)}
                  stroke="currentColor"
                  strokeDasharray="4 3"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                  opacity={0.6}
                />
              )}
            </svg>
            <span className={styles["muted"]}>{percentText(peak)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Plays the clip window from the continuous recordings and pauses at its end. */
function ClipPlayer({ cameraId, clip }: { cameraId: string; clip: Span }) {
  const timeline = useQuery(timelineQuery(cameraId, clip));
  const [seek, setSeek] = useState<SeekRequest | null>(null);
  const [paused, setPaused] = useState(true);
  const [status, setStatus] = useState<PlaybackStatus>({ kind: "idle" });
  const segments = timeline.data?.segments ?? [];
  const recorded = segments.length > 0;

  const play = () => {
    setPaused(false);
    setSeek((prev) => ({ ms: clip.startMs, seq: (prev?.seq ?? 0) + 1 }));
  };
  const playing = !paused && (status.kind === "playing" || status.kind === "loading");

  return (
    <section className={styles["player"]} aria-label="Bark clip">
      <PlaybackPlayer
        cameraId={cameraId}
        segments={segments}
        bounds={clip}
        seek={seek}
        rate={1}
        paused={paused}
        onTime={(ms) => {
          if (ms >= clip.endMs) setPaused(true);
        }}
        onStatus={setStatus}
        onEnded={() => setPaused(true)}
      />
      <div className={styles["actions"]}>
        <Button variant="primary" icon="play" onClick={play} disabled={!recorded}>
          {seek === null ? "Play clip" : "Replay clip"}
        </Button>
        {playing && (
          <Button icon="pause" onClick={() => setPaused(true)}>
            Pause
          </Button>
        )}
        <span className={`${styles["muted"]} num`}>
          {formatClock(clip.startMs)} to {formatClock(clip.endMs)}
        </span>
      </div>
      {timeline.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the recordings: {errorMessage(timeline.error)}
        </p>
      )}
      {timeline.isSuccess && !recorded && (
        <p className={styles["muted"]}>
          No recording covers this bark any more (retention may have deleted it).
        </p>
      )}
      {(status.kind === "nothing" || status.kind === "error") && (
        <p role={status.kind === "error" ? "alert" : undefined} className={styles["muted"]}>
          {status.message}
        </p>
      )}
    </section>
  );
}

/** "Save clip": the recordings clip export of the clip window, then a download link. */
function SaveClip({ cameraId, clip }: { cameraId: string; clip: Span }) {
  const create = useMutation({
    mutationFn: () =>
      apiRequest(apiRoutes.recordings.createClip, {
        body: { cameraId, fromMs: clip.startMs, toMs: clip.endMs },
      }),
  });
  return (
    <div>
      <Button onClick={() => create.mutate()} disabled={create.isPending || create.isSuccess}>
        Save clip
      </Button>
      {create.isError && (
        <p role="alert" className={styles["error"]}>
          Could not save the clip: {errorMessage(create.error)}
        </p>
      )}
      {create.data && <ClipDownload cameraId={cameraId} clipId={create.data.clipId} />}
    </div>
  );
}

function ClipDownload({ cameraId, clipId }: { cameraId: string; clipId: string }) {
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
        download={`${cameraId}-bark-${clipId}.mp4`}
      >
        Download clip
      </a>
    </p>
  );
}
