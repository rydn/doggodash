// One row of the live feed: thumbnail (or kind icon), title, identity chip, the VLM's one-line
// caption (phase 6, a note only) and a meta line. The whole row is one link to the event behind
// it (docs/ui-design.md 3.1).
import type { DetectionClass } from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { FeedCaption } from "../../components/captions/CaptionBlock.js";
import { cx, Icon, type IconName, RelativeTime } from "../../components/ui/index.js";
import { BARK_KIND_COLORS } from "../audio-label/labels.js";
import { CLASS_COLORS, trackDurationMs } from "../events/labels.js";
import { formatDuration } from "../storage/format.js";
import type { FeedItem, IdentityChipLook } from "./feed-math.js";
import styles from "./Home.module.css";

const CLASS_ICONS: Readonly<Record<DetectionClass, IconName>> = {
  dog: "paw",
  person: "person",
  cat: "cat",
  bird: "bird",
};

export interface FeedRowProps {
  item: FeedItem;
  title: string;
  /** The identity chip; null when there is none or it must stay hidden (blind review). */
  chip: IdentityChipLook | null;
  /**
   * A held-out (or not yet known) bark episode: no kind colour, no bark count and no link (the
   * episode drawer reveals the detected kind and confidence). See feed-math isBlindBark.
   */
  blind?: boolean;
  /** Appeared since the last render: animate in with an accent edge. */
  isNew?: boolean;
  /**
   * The caption must stay hidden (held-out span, or spans not loaded yet); default true. Live
   * items never show one (the caption is written after the event ends).
   */
  captionBlind?: boolean;
}

function RowCaption({ item, blind }: { item: FeedItem; blind: boolean }) {
  if (item.kind === "alert" || item.live) return null;
  const known = item.kind === "track" ? item.track.caption : item.episode.caption;
  return <FeedCaption blind={blind} known={known} />;
}

function RowLink({
  item,
  blind,
  children,
}: {
  item: FeedItem;
  blind: boolean;
  children: ReactNode;
}) {
  const className = styles["rowLink"];
  if (blind) return <div className={className}>{children}</div>;
  if (item.kind === "track") {
    return (
      <Link to="/events" search={{ track: item.track.id }} className={className}>
        {children}
      </Link>
    );
  }
  if (item.kind === "bark") {
    return (
      <Link to="/events" search={{ tab: "barks", episode: item.episode.id }} className={className}>
        {children}
      </Link>
    );
  }
  const { cameraId, tsMs } = item.notification;
  if (cameraId !== null) {
    return (
      <Link
        to="/timeline/$cameraId"
        params={{ cameraId }}
        search={{ t: tsMs }}
        className={className}
      >
        {children}
      </Link>
    );
  }
  return (
    <Link to="/health" className={className}>
      {children}
    </Link>
  );
}

function Thumb({ item, blind }: { item: FeedItem; blind: boolean }) {
  if (item.kind === "track") {
    const { track } = item;
    if (track.thumbnailUrl !== null) {
      return <img className={styles["thumb"]} src={track.thumbnailUrl} alt="" loading="lazy" />;
    }
    return (
      <span className={styles["thumb"]} style={{ color: CLASS_COLORS[track.class] }}>
        <Icon name={CLASS_ICONS[track.class]} size={28} />
      </span>
    );
  }
  if (item.kind === "bark") {
    return (
      <span
        className={styles["thumb"]}
        style={blind ? undefined : { color: BARK_KIND_COLORS[item.episode.kind] }}
      >
        <Icon name="wave" size={28} />
      </span>
    );
  }
  return (
    <span className={cx(styles["thumb"], styles["alertThumb"])}>
      <Icon name="bell" size={28} />
    </span>
  );
}

function Meta({ item, blind }: { item: FeedItem; blind: boolean }) {
  const parts: ReactNode[] = [];
  if (item.kind !== "alert") {
    if (item.live) {
      parts.push(
        <span key="live" className={styles["liveMeta"]}>
          <i className={styles["liveDot"]} aria-hidden="true" />
          live
        </span>,
      );
    } else {
      const ms =
        item.kind === "track"
          ? trackDurationMs(item.track)
          : (item.episode.endMs ?? item.episode.startMs) - item.episode.startMs;
      parts.push(
        <span key="dur" className="num">
          {formatDuration(ms)}
        </span>,
      );
    }
    if (item.kind === "bark" && !blind && item.episode.barkCount !== null) {
      const n = item.episode.barkCount;
      parts.push(
        <span key="count" className="num">
          {n} {n === 1 ? "bark" : "barks"}
        </span>,
      );
    }
  } else if (item.notification.body) {
    parts.push(
      <span key="body" className={styles["alertBody"]}>
        {item.notification.body}
      </span>,
    );
  }
  parts.push(<RelativeTime key="at" at={item.atMs} />);
  // Parts are separated by a dot in CSS (.meta > * + *::before).
  return <span className={styles["meta"]}>{parts}</span>;
}

export function FeedRow({
  item,
  title,
  chip,
  blind = false,
  isNew = false,
  captionBlind = true,
}: FeedRowProps) {
  return (
    <li className={cx(styles["row"], isNew && styles["rowNew"])} data-feed-key={item.key}>
      <RowLink item={item} blind={blind}>
        <Thumb item={item} blind={blind} />
        <span className={styles["rowText"]}>
          <span className={styles["rowTitle"]}>{title}</span>
          {chip && (
            <span className={styles["idChip"]} data-identity-chip="">
              <i className={styles["dot"]} style={{ background: chip.color }} />
              {chip.text}
            </span>
          )}
          <RowCaption item={item} blind={captionBlind || blind} />
          <Meta item={item} blind={blind} />
        </span>
      </RowLink>
    </li>
  );
}
