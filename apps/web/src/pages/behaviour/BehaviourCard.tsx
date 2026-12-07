// One candidate window of the behaviour review queue: why it was picked, the window looped from
// the continuous recordings with the dog's box drawn over it, and (not blind only) the model's
// best guess, the caption and the dog. A blind (held-out) card shows none of those: the
// evaluation runs on held-out windows.
import type { BehaviourReviewItem } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsById, dogsQuery } from "../../api/dogs.js";
import { Card, Chip, cx, Icon, RelativeTime } from "../../components/ui/index.js";
import { percentText } from "../events/barks/bark-labels.js";
import { formatDuration } from "../storage/format.js";
import { PlaybackPlayer, type SeekRequest } from "../timeline/PlaybackPlayer.js";
import type { PlaybackStatus } from "../timeline/playback-source.js";
import { timelineQuery } from "../timeline/queries.js";
import styles from "./Behaviour.module.css";
import {
  BEHAVIOUR_LABEL_NAMES,
  boxOnStage,
  REVIEW_REASON_LABELS,
  topScore,
} from "./behaviour-queue.js";

export interface BehaviourCardProps {
  item: BehaviourReviewItem;
  cameraName(cameraId: string): string;
  /** Start playing on mount (after the first tap of the session). */
  autoplay: boolean;
  /** Bumped by the page's Space key: toggles play/pause. */
  toggleSeq: number;
  /** The user started playback (unlocks autoplay of the next cards). */
  onPlayed(): void;
}

export function BehaviourCard({
  item,
  cameraName,
  autoplay,
  toggleSeq,
  onPlayed,
}: BehaviourCardProps) {
  const clip = { startMs: item.startMs, endMs: Math.max(item.endMs, item.startMs + 1) };
  const timeline = useQuery(timelineQuery(item.cameraId, clip));
  const segments = timeline.data?.segments ?? [];
  const recorded = segments.length > 0;
  const dogs = useQuery(dogsQuery());
  const blind = item.blind;
  const dog = !blind && item.dogId !== null ? dogsById(dogs.data?.dogs).get(item.dogId) : undefined;
  const guess = topScore(item);

  const [seek, setSeek] = useState<SeekRequest | null>(() =>
    autoplay ? { ms: clip.startMs, seq: 1 } : null,
  );
  const [paused, setPaused] = useState(!autoplay);
  const [status, setStatus] = useState<PlaybackStatus>({ kind: "idle" });

  const seekTo = (ms: number) => setSeek((prev) => ({ ms, seq: (prev?.seq ?? 0) + 1 }));
  const play = () => {
    onPlayed();
    setPaused(false);
    if (seek === null) seekTo(clip.startMs);
  };
  const toggle = () => (paused ? play() : setPaused(true));

  const latestToggle = useRef(toggle);
  latestToggle.current = toggle;
  const firstSeq = useRef(toggleSeq);
  useEffect(() => {
    if (toggleSeq !== firstSeq.current) latestToggle.current();
  }, [toggleSeq]);

  // The video's real aspect (loadedmetadata), so the box lands on the dog of a 4:3 camera too;
  // media events do not bubble, so the stage listens in the capture phase.
  const stageRef = useRef<HTMLDivElement>(null);
  const [frameAspect, setFrameAspect] = useState<number | null>(null);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const read = (video: EventTarget | null) => {
      if (video instanceof HTMLVideoElement && video.videoWidth > 0 && video.videoHeight > 0) {
        setFrameAspect(video.videoWidth / video.videoHeight);
      }
    };
    read(stage.querySelector("video"));
    const onMeta = (e: Event) => read(e.target);
    stage.addEventListener("loadedmetadata", onMeta, true);
    stage.addEventListener("resize", onMeta, true);
    return () => {
      stage.removeEventListener("loadedmetadata", onMeta, true);
      stage.removeEventListener("resize", onMeta, true);
    };
  }, []);

  const box = boxOnStage(item.box, frameAspect);
  return (
    <Card
      as="article"
      flush
      className={styles["card"]}
      aria-label={`Behaviour window on ${cameraName(item.cameraId)}`}
    >
      <div className={styles["meta"]}>
        {blind ? (
          <Chip tone="warn" title="This window is in a held-out span: no guess is shown">
            Blind review
          </Chip>
        ) : (
          <Chip>{REVIEW_REASON_LABELS[item.reason]}</Chip>
        )}
        <span className={styles["camera"]}>{cameraName(item.cameraId)}</span>
        <RelativeTime at={item.startMs} />
        <span className="num">{formatDuration(clip.endMs - clip.startMs)}</span>
        {guess && (
          <span className="num" data-guess="">
            Model: {BEHAVIOUR_LABEL_NAMES[guess.kind].toLowerCase()} {percentText(guess.score)}
          </span>
        )}
      </div>

      <div className={styles["stage"]} ref={stageRef}>
        <PlaybackPlayer
          cameraId={item.cameraId}
          segments={segments}
          bounds={clip}
          seek={seek}
          rate={1}
          paused={paused}
          muted
          onTime={(ms) => {
            // Looped: back to the window start at its end.
            if (ms >= clip.endMs) seekTo(clip.startMs);
          }}
          onStatus={setStatus}
          onEnded={() => seekTo(clip.startMs)}
        />
        <i
          className={styles["box"]}
          aria-hidden="true"
          data-dog-box=""
          style={{
            left: `${box.left * 100}%`,
            top: `${box.top * 100}%`,
            width: `${box.width * 100}%`,
            height: `${box.height * 100}%`,
          }}
        />
        <button
          type="button"
          className={cx(styles["bigPlay"], !paused && styles["bigPlayPlaying"])}
          aria-label={paused ? "Play window" : "Pause window"}
          aria-keyshortcuts="Space"
          disabled={!recorded}
          onClick={toggle}
        >
          <Icon name={paused ? "play" : "pause"} size={36} />
        </button>
      </div>

      {timeline.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the recordings: {errorMessage(timeline.error)}
        </p>
      )}
      {timeline.isSuccess && !recorded && (
        <p className={cx(styles["muted"], styles["pad"])}>
          No recording covers this window any more.
        </p>
      )}
      {(status.kind === "nothing" || status.kind === "error") && (
        <p className={cx(styles["muted"], styles["pad"])}>{status.message}</p>
      )}

      {!blind && item.caption !== null && (
        <p className={styles["caption"]}>
          <span className={styles["muted"]}>Auto caption (may be wrong): </span>
          {item.caption}
        </p>
      )}
      <div className={styles["whichDog"]}>
        {dog && (
          <Chip color={dog.color} tone="accent">
            Looks like {dog.name}
          </Chip>
        )}
        <Link
          className={styles["trackLink"]}
          to="/events"
          // A blind window opens the track drawer blind too: no identity guess.
          search={{ track: item.trackId, ...(blind && { blind: true }) }}
        >
          Dog track
        </Link>
      </div>
    </Card>
  );
}
