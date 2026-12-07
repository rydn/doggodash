// Quick actions: the two work queues (with their sizes) and a camera picker for the timeline.
import type { CameraSummary } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { queueBadge } from "../../components/nav/nav-items.js";
import { barkQueueCountQuery, dogQueueCountQuery } from "../../components/nav/queue-counts.js";
import { Button, Card, CardHeader, Icon, Sheet } from "../../components/ui/index.js";
import { sortCameras } from "../live/LivePage.js";
import styles from "./Home.module.css";

/** "Tag 3 dog tracks" / "Tag 20+ dog tracks" / "Tag dog tracks" (empty or loading). */
export function queueText(verb: string, noun: string, badge: string | null): string {
  if (badge === null) return `${verb} ${noun}s`;
  return `${verb} ${badge} ${badge === "1" ? noun : `${noun}s`}`;
}

export function QuickActions({ cameras }: { cameras: readonly CameraSummary[] | undefined }) {
  const dogQueue = useQuery(dogQueueCountQuery());
  const barkQueue = useQuery(barkQueueCountQuery());
  const [picking, setPicking] = useState(false);
  const dogBadge = dogQueue.data ? queueBadge(dogQueue.data.count, dogQueue.data.hasMore) : null;
  const barkBadge = barkQueue.data
    ? queueBadge(barkQueue.data.count, barkQueue.data.hasMore)
    : null;
  const list = cameras ? sortCameras(cameras) : [];

  return (
    <Card aria-labelledby="home-actions-title">
      <CardHeader id="home-actions-title" title="Quick actions" />
      <ul className={styles["actions"]}>
        <li>
          <Link to="/dogs/tag" className={styles["action"]}>
            <Icon name="tag" />
            <span>{queueText("Tag", "dog track", dogBadge)}</span>
          </Link>
        </li>
        <li>
          <Link to="/barks/review" className={styles["action"]}>
            <Icon name="wave" />
            <span>{queueText("Review", "bark", barkBadge)}</span>
          </Link>
        </li>
        <li>
          <Button
            icon="clock"
            block
            className={styles["action"]}
            disabled={list.length === 0}
            onClick={() => setPicking(true)}
          >
            Open timeline
          </Button>
        </li>
      </ul>
      <Sheet open={picking} onClose={() => setPicking(false)} title="Open the timeline of">
        <ul className={styles["pickList"]}>
          {list.map((camera) => (
            <li key={camera.id}>
              <Link
                to="/timeline/$cameraId"
                params={{ cameraId: camera.id }}
                className={styles["action"]}
                onClick={() => setPicking(false)}
              >
                <Icon name="camera" />
                <span>{camera.name}</span>
              </Link>
            </li>
          ))}
        </ul>
      </Sheet>
    </Card>
  );
}
