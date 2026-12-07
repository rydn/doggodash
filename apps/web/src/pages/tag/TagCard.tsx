// The card of one track in the tagging queue: a big picture (the track thumbnail, or a tapped
// crop), a strip of up to six crops, camera, time and duration, and the guess chip when one may
// be shown (never for a held-out track: the caller passes visibleGuess(detail)).
import type { Dog, TrackIdentity, TrackSummary } from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Card, Chip, cx, RelativeTime, Skeleton } from "../../components/ui/index.js";
import { cropImageUrl } from "./queries.js";
import styles from "./Tag.module.css";

/** Crops in the strip. */
export const CROP_STRIP_MAX = 6;

export interface TagCardProps {
  track: TrackSummary;
  detail: TrackIdentity | undefined;
  cameraName: string;
  guess: { dog: Dog; confidence: number | null } | null;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
}

export function TagCard({ track, detail, cameraName, guess }: TagCardProps) {
  const crops = (detail?.embeddings ?? []).filter((e) => e.hasImage).slice(0, CROP_STRIP_MAX);
  const [picked, setPicked] = useState<number | null>(null);
  const pickedCrop = crops.find((c) => c.embeddingId === picked);
  const firstCrop = crops[0];
  const src = pickedCrop
    ? cropImageUrl(pickedCrop.embeddingId)
    : (track.thumbnailUrl ?? (firstCrop ? cropImageUrl(firstCrop.embeddingId) : null));

  return (
    <Card as="article" flush className={styles["card"]} aria-label={`Track on ${cameraName}`}>
      <div className={cx(styles["media"], pickedCrop && styles["mediaCrop"])}>
        {src ? (
          <img src={src} alt={pickedCrop ? "Crop of the dog" : `Dog on ${cameraName}`} />
        ) : detail ? (
          <span className={styles["noImage"]}>No picture</span>
        ) : (
          <Skeleton variant="tile" />
        )}
      </div>
      {crops.length > 0 && (
        <ul className={styles["strip"]} aria-label="Crops">
          {crops.map((c, i) => (
            <li key={c.embeddingId}>
              <button
                type="button"
                className={styles["thumb"]}
                aria-pressed={picked === c.embeddingId}
                aria-label={`Crop ${i + 1}`}
                onClick={() => setPicked(picked === c.embeddingId ? null : c.embeddingId)}
              >
                <img src={cropImageUrl(c.embeddingId)} alt="" loading="lazy" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={styles["meta"]}>
        <span className={styles["camera"]}>{cameraName}</span>
        <RelativeTime at={track.startMs} />
        <span className="num">
          {formatDuration((track.endMs ?? track.lastSeenMs) - track.startMs)}
        </span>
        {guess && (
          <Chip color={guess.dog.color} tone="accent">
            Looks like {guess.dog.name}
            {guess.confidence !== null && ` - ${Math.round(guess.confidence * 100)} %`}
          </Chip>
        )}
        <Link
          className={styles["clip"]}
          to="/events"
          // A held-out (or not yet known) track opens the drawer blind: no model guess.
          search={{ track: track.id, ...((!detail || detail.heldOut) && { blind: true }) }}
        >
          Clip
        </Link>
      </div>
    </Card>
  );
}
