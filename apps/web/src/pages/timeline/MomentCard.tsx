// The card under the timeline's player after a marker or bark tap: what was tapped, its auto
// caption (CaptionBlock: one request for the tapped subject only; hidden in held-out spans, which
// stay hidden while they load) and "Open in events". The caption never hides the event or bark.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CaptionBlock } from "../../components/captions/CaptionBlock.js";
import { isTrackCaptionBlind } from "../../components/captions/caption-math.js";
import { IconButton } from "../../components/ui/index.js";
import { labelSpansQuery } from "../audio-label/queries.js";
import { isEpisodeBlind } from "../barks/held-out.js";
import { spansQuery } from "../identity-review/queries.js";
import styles from "./Timeline.module.css";
import { formatClock } from "./timeline-math.js";

export interface Moment {
  kind: "track" | "bark";
  /** The first (oldest) track or episode of the tapped block. */
  id: number;
  cameraId: string;
  startMs: number;
  endMs: number | null;
  /** "Dog", "Bark", ... */
  label: string;
  /** Other tracks or episodes merged into the tapped block. */
  more: number;
}

export function MomentCard({ moment, onClose }: { moment: Moment; onClose(): void }) {
  const isTrack = moment.kind === "track";
  const identitySpans = useQuery({ ...spansQuery(), enabled: isTrack });
  const labelSpans = useQuery({ ...labelSpansQuery(), enabled: !isTrack });
  const blind = isTrack
    ? isTrackCaptionBlind(moment, identitySpans.isSuccess ? identitySpans.data : undefined)
    : isEpisodeBlind(moment, labelSpans.isSuccess ? labelSpans.data : undefined);
  const search = isTrack ? { track: moment.id } : { tab: "barks" as const, episode: moment.id };

  return (
    <section className={styles["moment"]} aria-label="Selected moment">
      <header className={styles["momentHeader"]}>
        <strong>
          {moment.label} at {formatClock(moment.startMs)}
          {moment.more > 0 && ` (+${moment.more} more)`}
        </strong>
        <Link to="/events" search={search}>
          Open in events
        </Link>
        <IconButton icon="close" label="Close" onClick={onClose} />
      </header>
      <CaptionBlock kind={moment.kind} id={moment.id} blind={blind} />
    </section>
  );
}
