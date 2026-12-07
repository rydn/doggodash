// Home digest cards (docs/summaries-design.md 3.5): "Today so far" (headline, a few lines, one
// chip per dog) and "Yesterday" (headline), each opening /digest/$day. Plain text from the
// server's blind-safe digest; the optional prose sits below the facts, labelled, never in their
// place. No chart code: this is in the eager chunk.
import type { Digest, DigestProse, Dog } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { errorMessage } from "../../api/client.js";
import { Card, CardHeader, Chip, Skeleton } from "../../components/ui/index.js";
import {
  digestDogLook,
  digestTitle,
  homeLines,
  previousDay,
  proseLabel,
} from "../digest/digest-math.js";
import { digestQuery } from "../digest/queries.js";
import styles from "./Home.module.css";

/** The server starts a closed day's prose on the first read and never waits for it. */
export const PROSE_POLL_MS = 10_000;

/**
 * Ask once more for a closed day's digest about PROSE_POLL_MS after the first answer came without
 * prose (it may be on its way); caption.updated and stats.updated refetch it too. Never polls again.
 */
export function prosePollMs(
  digest: Pick<Digest, "partial" | "prose"> | undefined,
  dataUpdateCount: number,
): number | false {
  if (!digest || digest.partial || digest.prose !== null) return false;
  return dataUpdateCount <= 1 ? PROSE_POLL_MS : false;
}

export function DigestProseBlock({ prose }: { prose: DigestProse }) {
  return (
    <figure className={styles["prose"]}>
      <blockquote className={styles["proseText"]}>{prose.text}</blockquote>
      <figcaption className={styles["muted"]}>{proseLabel(prose)}, can be wrong</figcaption>
    </figure>
  );
}

function ReadLink({ day, label }: { day: string; label: string }) {
  return (
    <Link
      to="/digest/$day"
      params={{ day }}
      className={styles["headerLink"]}
      aria-label={`${label}: read the digest`}
    >
      Read
    </Link>
  );
}

function TodayDigest({ digest, dogs }: { digest: Digest; dogs: readonly Dog[] }) {
  const title = digestTitle(digest.day, digest.day, digest.partial);
  const id = "home-digest-today";
  return (
    <Card aria-labelledby={id}>
      <CardHeader id={id} title={title} action={<ReadLink day={digest.day} label={title} />} />
      <p className={styles["digestHeadline"]}>{digest.headline}</p>
      {homeLines(digest).length > 0 && (
        <ul className={styles["digestLines"]}>
          {homeLines(digest).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {digest.dogs.length > 0 && (
        <ul className={styles["digestChips"]} aria-label="Dogs today">
          {digest.dogs.map((row) => {
            const look = digestDogLook(row.dogKey, dogs);
            return (
              <li key={row.dogKey}>
                <Chip color={look.color} title={row.line}>
                  {look.label}
                </Chip>
              </li>
            );
          })}
        </ul>
      )}
      {digest.prose && <DigestProseBlock prose={digest.prose} />}
    </Card>
  );
}

function YesterdayDigest({ digest }: { digest: Digest }) {
  const id = "home-digest-yesterday";
  return (
    <Card aria-labelledby={id}>
      <CardHeader
        id={id}
        title="Yesterday"
        action={<ReadLink day={digest.day} label="Yesterday" />}
      />
      <p className={styles["digestHeadline"]}>{digest.headline}</p>
      {digest.prose && <DigestProseBlock prose={digest.prose} />}
    </Card>
  );
}

export function DigestCards({ dogs }: { dogs: readonly Dog[] }) {
  const today = useQuery(digestQuery(undefined));
  const yesterdayDay = today.data ? previousDay(today.data.day) : undefined;
  const yesterday = useQuery({
    ...digestQuery(yesterdayDay),
    enabled: yesterdayDay !== undefined,
    refetchInterval: (query) => prosePollMs(query.state.data, query.state.dataUpdateCount),
  });

  if (today.isPending) {
    return (
      <section className={styles["digest"]} aria-label="Daily digest" aria-busy="true">
        <Skeleton variant="block" height={96} />
      </section>
    );
  }
  if (!today.data) {
    return (
      <section className={styles["digest"]} aria-label="Daily digest">
        <p className={styles["muted"]}>
          The daily digest is not available: {errorMessage(today.error)}
        </p>
      </section>
    );
  }
  return (
    <section className={styles["digest"]} aria-label="Daily digest">
      <TodayDigest digest={today.data} dogs={dogs} />
      {yesterday.data && <YesterdayDigest digest={yesterday.data} />}
    </section>
  );
}
