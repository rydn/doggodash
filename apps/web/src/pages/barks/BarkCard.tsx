// One bark episode of the review queue: the kind chip and facts, the clip played from the
// continuous recordings with a big round Play button, the waveform of the same window (tap to
// seek) and "which dog". A blind (held-out) card shows no detected kind, bark count or
// confidence, and the waveform does not colour the episode by kind.
import type { BarkEpisodeDetail, BarkEpisodeSummary } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsById, dogsQuery } from "../../api/dogs.js";
import { Card, Chip, cx, Icon, RelativeTime } from "../../components/ui/index.js";
import { BARK_KIND_COLORS, BARK_KIND_LABELS } from "../audio-label/labels.js";
import { WaveformStrip } from "../audio-label/WaveformStrip.js";
import { percentText } from "../events/barks/bark-labels.js";
import { formatDuration } from "../storage/format.js";
import { trackIdentityQuery } from "../tag/queries.js";
import { visibleGuess } from "../tag/tag-queue.js";
import { PlaybackPlayer, type SeekRequest } from "../timeline/PlaybackPlayer.js";
import type { PlaybackStatus } from "../timeline/playback-source.js";
import { timelineQuery } from "../timeline/queries.js";
import styles from "./Barks.module.css";
import { clipWindow } from "./bark-queue.js";
import { waveformQuery } from "./queries.js";

export interface BarkCardProps {
  episode: BarkEpisodeSummary;
  /** The detail (candidates); undefined while loading. */
  detail: BarkEpisodeDetail | undefined;
  cameraName(cameraId: string): string;
  /** Held out (blind review): hide every prediction. */
  blind: boolean;
  /** Start playing on mount (after the first tap of the session). */
  autoplay: boolean;
  /** Bumped by the page's Space key: toggles play/pause. */
  toggleSeq: number;
  /** The user started playback (unlocks autoplay of the next cards). */
  onPlayed(): void;
  /** Open the correction sheet of the episode's track. */
  onChangeDog(trackId: number): void;
}

export function BarkCard({
  episode: ep,
  detail,
  cameraName,
  blind,
  autoplay,
  toggleSeq,
  onPlayed,
  onChangeDog,
}: BarkCardProps) {
  const clip = clipWindow(ep);
  const nowMs = Date.now();
  const durationMs = Math.max(0, (ep.endMs ?? nowMs) - ep.startMs);
  const timeline = useQuery(timelineQuery(ep.cameraId, clip));
  const waveform = useQuery(waveformQuery(ep.cameraId, clip));
  const segments = timeline.data?.segments ?? [];
  const recorded = segments.length > 0;

  const [seek, setSeek] = useState<SeekRequest | null>(() =>
    autoplay ? { ms: clip.startMs, seq: 1 } : null,
  );
  const [paused, setPaused] = useState(!autoplay);
  const [status, setStatus] = useState<PlaybackStatus>({ kind: "idle" });
  const [playheadMs, setPlayheadMs] = useState<number | null>(null);

  const seekTo = (ms: number) => setSeek((prev) => ({ ms, seq: (prev?.seq ?? 0) + 1 }));
  const play = () => {
    onPlayed();
    setPaused(false);
    // From the start when never played or at the end; else resume where it paused.
    if (seek === null || playheadMs === null || playheadMs >= clip.endMs) seekTo(clip.startMs);
  };
  const toggle = () => (paused ? play() : setPaused(true));

  const latestToggle = useRef(toggle);
  latestToggle.current = toggle;
  const firstSeq = useRef(toggleSeq);
  useEffect(() => {
    if (toggleSeq !== firstSeq.current) latestToggle.current();
  }, [toggleSeq]);

  const markers =
    blind || ep.endMs === null
      ? null
      : {
          episodes: [
            { id: ep.id, startMs: ep.startMs, endMs: ep.endMs, kind: ep.kind, review: ep.review },
          ],
          labels: [],
          coverage: [],
        };

  return (
    <Card
      as="article"
      flush
      className={styles["card"]}
      aria-label={`Bark on ${cameraName(ep.cameraId)}`}
    >
      <div className={styles["meta"]}>
        {blind ? (
          <Chip tone="warn" title="This bark is in a held-out span: no prediction is shown">
            Blind review
          </Chip>
        ) : (
          <Chip color={BARK_KIND_COLORS[ep.kind]}>{BARK_KIND_LABELS[ep.kind]}</Chip>
        )}
        <span className={styles["camera"]}>{cameraName(ep.cameraId)}</span>
        <RelativeTime at={ep.startMs} />
        <span className="num">{formatDuration(durationMs)}</span>
        {!blind && ep.barkCount !== null && (
          <span className="num">
            {ep.barkCount} {ep.barkCount === 1 ? "bark" : "barks"}
          </span>
        )}
        {!blind && ep.confidence !== null && (
          <span className="num">{percentText(ep.confidence)} sure</span>
        )}
      </div>

      <div className={styles["stage"]}>
        <PlaybackPlayer
          cameraId={ep.cameraId}
          segments={segments}
          bounds={clip}
          seek={seek}
          rate={1}
          paused={paused}
          onTime={(ms) => {
            setPlayheadMs(ms);
            if (ms >= clip.endMs) setPaused(true);
          }}
          onStatus={setStatus}
          onEnded={() => setPaused(true)}
        />
        <button
          type="button"
          className={cx(styles["bigPlay"], !paused && styles["bigPlayPlaying"])}
          aria-label={paused ? "Play bark" : "Pause bark"}
          aria-keyshortcuts="Space"
          disabled={!recorded}
          onClick={toggle}
        >
          <Icon name={paused ? "play" : "pause"} size={36} />
        </button>
      </div>

      <div className={styles["wave"]}>
        <WaveformStrip
          view={clip}
          waveform={waveform.data ?? null}
          markers={markers}
          labels={[]}
          spans={[]}
          playheadMs={playheadMs}
          selected={null}
          nowMs={nowMs}
          onSeek={(t) => {
            setPlayheadMs(t);
            seekTo(t);
          }}
          onSelect={(_, startMs) => {
            setPlayheadMs(startMs);
            seekTo(startMs);
          }}
        />
      </div>

      {timeline.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the recordings: {errorMessage(timeline.error)}
        </p>
      )}
      {timeline.isSuccess && !recorded && (
        <p className={styles["muted"]}>No recording covers this bark any more.</p>
      )}
      {(status.kind === "nothing" || status.kind === "error") && (
        <p className={styles["muted"]}>{status.message}</p>
      )}

      <WhichDog episode={ep} detail={detail} cameraName={cameraName} onChangeDog={onChangeDog} />
    </Card>
  );
}

function WhichDog({
  episode: ep,
  detail,
  cameraName,
  onChangeDog,
}: {
  episode: BarkEpisodeSummary;
  detail: BarkEpisodeDetail | undefined;
  cameraName(cameraId: string): string;
  onChangeDog(trackId: number): void;
}) {
  const dogs = useQuery(dogsQuery());
  const trackId = ep.trackId;
  const identity = useQuery({ ...trackIdentityQuery(trackId ?? 0), enabled: trackId !== null });
  const byId = dogsById(dogs.data?.dogs);

  if (trackId !== null) {
    // The blind identity detail: a held-out track never shows the matcher's guess.
    const id = identity.data?.trackId === trackId ? identity.data : undefined;
    const corrected =
      id?.correction?.kind === "dog" && id.correction.dogId !== null
        ? byId.get(id.correction.dogId)
        : undefined;
    const guess = visibleGuess(id);
    const guessDog = guess ? byId.get(guess.dogId) : undefined;
    return (
      <div className={styles["whichDog"]}>
        <span className={styles["muted"]}>Which dog:</span>
        {corrected ? (
          <Chip color={corrected.color} tone="ok">
            {corrected.name}
          </Chip>
        ) : guessDog ? (
          <Chip color={guessDog.color} tone="accent">
            Looks like {guessDog.name}
          </Chip>
        ) : (
          <Chip>{id ? "Unknown dog" : "…"}</Chip>
        )}
        <button type="button" className={styles["linkButton"]} onClick={() => onChangeDog(trackId)}>
          Change dog
        </button>
        <Link
          className={styles["trackLink"]}
          to="/events"
          // A held-out (or not yet known) track opens the drawer blind: no model guess.
          search={{ track: trackId, ...((!id || id.heldOut) && { blind: true }) }}
        >
          Dog track
        </Link>
      </div>
    );
  }

  const candidates = detail?.candidates ?? [];
  if (candidates.length === 0) {
    return (
      <p className={cx(styles["whichDog"], styles["muted"])}>No dog was seen during this bark.</p>
    );
  }
  return (
    <div className={styles["whichDog"]}>
      <span className={styles["muted"]}>Seen then:</span>
      <ul className={styles["candidates"]} aria-label="Dog tracks seen then">
        {candidates.map((c) => (
          <li key={c.trackId}>
            <Link to="/events" search={{ track: c.trackId }}>
              Dog track on {cameraName(c.cameraId)}
            </Link>
            <span className="num">, {percentText(c.overlap)} overlap</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
