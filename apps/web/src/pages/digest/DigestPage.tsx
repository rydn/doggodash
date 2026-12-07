// /digest/$day (docs/summaries-design.md 3.5): the day's digest. Day arrows, the summary (and the
// optional prose, labelled, below the facts), the household and its barks, a card per dog (a
// grey card names nobody for a blind review), a card per camera and the notable moments. Every
// bark is counted: the digest never hides one. Lazy route: its own chunk, no chart library
// (the hourly strip is the inline-SVG MiniBars).
import {
  type Digest,
  type DigestCamera,
  type DigestDog,
  type Dog,
  type QualityGrade,
  STATS_DOG_KEYS,
  type StatsDay,
} from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import { captionSourceLabel } from "../../components/captions/caption-math.js";
import {
  Card,
  CardHeader,
  Chip,
  type ChipTone,
  EmptyState,
  Icon,
  MiniBars,
  RelativeTime,
  Skeleton,
  useNow,
} from "../../components/ui/index.js";
import { DigestProseBlock } from "../home/DigestCards.js";
import { barkDayLink, boutLink, dogDaysLink } from "../stats/links.js";
import { statsDaysQuery } from "../stats/queries.js";
import { StatsLinkTo } from "../stats/StatsLink.js";
import { dayStartMs } from "../stats/stats-time.js";
import { formatDuration } from "../storage/format.js";
import styles from "./Digest.module.css";
import {
  canGoNext,
  captionLink,
  clockIn,
  DIGEST_BEHAVIOUR_LABELS,
  digestDogLook,
  digestTitle,
  formatDigestDay,
  nextDay,
  previousDay,
  times,
  todayIn,
} from "./digest-math.js";
import { digestQuery } from "./queries.js";

const QUALITY: Readonly<Record<QualityGrade, { label: string; tone: ChipTone }>> = {
  good: { label: "Good data", tone: "ok" },
  partial: { label: "Partial data", tone: "warn" },
  poor: { label: "Poor coverage", tone: "danger" },
  none: { label: "No data", tone: "neutral" },
};

const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <span className={styles["figure"]}>
      <b className="num">{value}</b> {label}
    </span>
  );
}

function DayNav({ day, today }: { day: string; today: string }) {
  const prev = previousDay(day);
  const next = nextDay(day);
  return (
    <nav className={styles["dayNav"]} aria-label="Days">
      <Link
        to="/digest/$day"
        params={{ day: prev }}
        className={styles["arrow"]}
        aria-label={`Previous day, ${formatDigestDay(prev)}`}
      >
        <span aria-hidden="true">‹</span>
      </Link>
      <span className={styles["dayLabel"]}>{formatDigestDay(day)}</span>
      {canGoNext(day, today) ? (
        <Link
          to="/digest/$day"
          params={{ day: next }}
          className={styles["arrow"]}
          aria-label={`Next day, ${formatDigestDay(next)}`}
        >
          <span aria-hidden="true">›</span>
        </Link>
      ) : (
        <span className={styles["arrowOff"]} aria-hidden="true">
          ›
        </span>
      )}
    </nav>
  );
}

function SummaryCard({
  digest,
  title,
  household,
}: {
  digest: Digest;
  title: string;
  household: StatsDay | undefined;
}) {
  const look = QUALITY[digest.quality.grade];
  return (
    <Card aria-labelledby="digest-summary">
      <CardHeader id="digest-summary" title={title} />
      <div className={styles["quality"]}>
        <Chip tone={look.tone}>{look.label + (digest.quality.partial ? " *" : "")}</Chip>
        {digest.builtMs !== null && (
          <span className={styles["muted"]}>
            updated <RelativeTime at={digest.builtMs} />
          </span>
        )}
      </div>
      <p className={styles["headline"]}>{digest.headline}</p>
      {digest.lines.length > 0 && (
        <ul className={styles["lines"]}>
          {digest.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {household && (
        <div className={styles["hourly"]}>
          <MiniBars
            title="Dog activity by hour (minutes)"
            values={household.hourly.activeMs.map((ms) => Math.round(ms / 60_000))}
            labels={HOUR_LABELS}
            formatValue={(v) => `${v} min`}
          />
          <MiniBars
            title="Bark episodes by hour"
            values={household.hourly.barkEpisodes}
            labels={HOUR_LABELS}
            color="var(--warn)"
            height={32}
          />
          <div className={styles["hourAxis"]} aria-hidden="true">
            <span>00</span>
            <span>12</span>
            <span>23</span>
          </div>
        </div>
      )}
      {digest.prose && <DigestProseBlock prose={digest.prose} />}
    </Card>
  );
}

function HouseholdCard({ digest }: { digest: Digest }) {
  const hh = digest.household;
  return (
    <Card aria-labelledby="digest-household">
      <CardHeader id="digest-household" title="Household" as="h2" />
      <h3 className={styles["subhead"]}>Barking</h3>
      {hh.barkEpisodes === 0 ? (
        <p className={styles["muted"]}>No barking.</p>
      ) : (
        <p className={styles["figures"]}>
          <Figure value={String(hh.barkEpisodes)} label="bark episodes" />
          <Figure value={formatDuration(hh.barkMs)} label="barking" />
        </p>
      )}
      <ul className={styles["links"]}>
        {hh.longestBout && (
          <li>
            <StatsLinkTo link={boutLink(hh.longestBout)} className={styles["link"]}>
              Longest bout: {formatDuration(hh.longestBout.durationMs)} at{" "}
              {clockIn(hh.longestBout.startMs, digest.timezone)}
            </StatsLinkTo>
          </li>
        )}
        <li>
          <StatsLinkTo link={barkDayLink(digest.day)} className={styles["link"]}>
            Every bark of the day
          </StatsLinkTo>
        </li>
      </ul>
      <h3 className={styles["subhead"]}>Also seen</h3>
      <ul className={styles["links"]}>
        <li>
          <StatsLinkTo
            link={dogDaysLink(STATS_DOG_KEYS.household, digest.day)}
            className={styles["link"]}
          >
            Dogs together {formatDuration(hh.togetherMs)}
          </StatsLinkTo>
        </li>
        <li>
          <StatsLinkTo
            link={dogDaysLink(STATS_DOG_KEYS.person, digest.day)}
            className={styles["link"]}
          >
            People {formatDuration(hh.personMs)}
          </StatsLinkTo>
        </li>
        <li>
          <StatsLinkTo
            link={dogDaysLink(STATS_DOG_KEYS.other, digest.day)}
            className={styles["link"]}
          >
            Other animals {formatDuration(hh.otherAnimalMs)}
          </StatsLinkTo>
        </li>
      </ul>
    </Card>
  );
}

function DogCard({ row, day, dogs }: { row: DigestDog; day: string; dogs: readonly Dog[] }) {
  const look = digestDogLook(row.dogKey, dogs);
  const id = `digest-dog-${row.dogKey}`;
  const title: ReactNode = (
    <span className={styles["dogTitle"]}>
      {look.color && <i className={styles["dot"]} style={{ background: look.color }} />}
      {look.label}
    </span>
  );
  return (
    <li>
      <Card aria-labelledby={id} className={look.hidden ? styles["hiddenCard"] : undefined}>
        <CardHeader
          id={id}
          title={title}
          as="h3"
          action={
            <StatsLinkTo link={dogDaysLink(row.dogKey, day)} className={styles["link"]}>
              Events
            </StatsLinkTo>
          }
        />
        <p>{row.line}</p>
        <p className={styles["figures"]}>
          <Figure value={formatDuration(row.day.activeMs)} label="active" />
          <Figure value={formatDuration(row.day.restingMs)} label="resting" />
          <Figure value={formatDuration(row.day.visibleMs)} label="seen" />
          <Figure value={String(row.day.barkEpisodes)} label="bark episodes" />
        </p>
        {row.behaviours.length > 0 && (
          <ul className={styles["behaviours"]}>
            {row.behaviours.map((b) => (
              <li key={b.kind}>
                {DIGEST_BEHAVIOUR_LABELS[b.kind]} {times(b.count)} ({formatDuration(b.totalMs)})
              </li>
            ))}
          </ul>
        )}
      </Card>
    </li>
  );
}

function CameraCard({
  camera,
  name,
  day,
  timezone,
}: {
  camera: DigestCamera;
  name: string;
  day: string;
  timezone: string;
}) {
  const id = `digest-camera-${camera.cameraId}`;
  return (
    <li>
      <Card aria-labelledby={id}>
        <CardHeader
          id={id}
          title={name}
          as="h3"
          action={
            <Link
              to="/timeline/$cameraId"
              params={{ cameraId: camera.cameraId }}
              search={{ t: dayStartMs(day, timezone) }}
              className={styles["link"]}
            >
              Open timeline
            </Link>
          }
        />
        <p>{camera.line}</p>
        <p className={styles["figures"]}>
          <Figure value={formatDuration(camera.recording.recordedMs)} label="recorded" />
          <Figure value={formatDuration(camera.recording.motionMs)} label="with movement" />
          <Figure value={formatDuration(camera.recording.activeMs)} label="active" />
        </p>
      </Card>
    </li>
  );
}

function NotableMoments({
  digest,
  cameraName,
}: {
  digest: Digest;
  cameraName: (id: string) => string;
}) {
  if (digest.captions.length === 0) return null;
  return (
    <Card aria-labelledby="digest-notable">
      <CardHeader id="digest-notable" title="Notable moments" />
      <ul className={styles["moments"]}>
        {digest.captions.map((hit) => (
          <li key={hit.id}>
            <Link to="/events" search={captionLink(hit)} className={styles["moment"]}>
              <span className={styles["momentMeta"]}>
                <span className="num">{clockIn(hit.startMs, digest.timezone)}</span>{" "}
                {cameraName(hit.cameraId)}
                {hit.subjectKind === "bark" && (
                  <>
                    {" "}
                    <Icon name="wave" size={14} title="Bark" />
                  </>
                )}
              </span>
              <span>{hit.text}</span>
              <span className={styles["muted"]}>{captionSourceLabel(hit)}, can be wrong</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function DigestView({
  digest,
  today,
  dogs,
  cameraName,
  household,
}: {
  digest: Digest;
  today: string;
  dogs: readonly Dog[];
  cameraName: (id: string) => string;
  household: StatsDay | undefined;
}) {
  const title = digestTitle(digest.day, today, digest.partial);
  return (
    <>
      <DayNav day={digest.day} today={today} />
      <SummaryCard digest={digest} title={title} household={household} />
      <HouseholdCard digest={digest} />
      {digest.dogs.length > 0 && (
        <section aria-labelledby="digest-dogs">
          <h2 id="digest-dogs" className={styles["sectionTitle"]}>
            Dogs
          </h2>
          <ul className={styles["grid"]}>
            {digest.dogs.map((row) => (
              <DogCard key={row.dogKey} row={row} day={digest.day} dogs={dogs} />
            ))}
          </ul>
        </section>
      )}
      <NotableMoments digest={digest} cameraName={cameraName} />
      {digest.cameras.length > 0 && (
        <section aria-labelledby="digest-cameras">
          <h2 id="digest-cameras" className={styles["sectionTitle"]}>
            Cameras
          </h2>
          <ul className={styles["grid"]}>
            {digest.cameras.map((camera) => (
              <CameraCard
                key={camera.cameraId}
                camera={camera}
                name={cameraName(camera.cameraId)}
                day={digest.day}
                timezone={digest.timezone}
              />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** `day` undefined: today in the stats timezone; null: the URL's day is not a date. */
export function DigestPage({ day }: { day: string | null | undefined }) {
  const nowMs = useNow(60_000);
  const digest = useQuery({ ...digestQuery(day ?? undefined), enabled: day !== null });
  const dogs = useQuery(dogsQuery());
  const cameras = useQuery(camerasQuery());
  const shownDay = digest.data?.day;
  const household = useQuery({
    ...statsDaysQuery({
      from: shownDay ?? "",
      to: shownDay ?? "",
      dogKey: STATS_DOG_KEYS.household,
    }),
    enabled: shownDay !== undefined,
  });
  const cameraName = (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id;

  let body: ReactNode;
  if (day === null) {
    body = (
      <EmptyState
        icon="clock"
        title="That is not a day"
        action={<Link to="/digest">Go to today</Link>}
      />
    );
  } else if (digest.isPending) {
    body = (
      <div aria-busy="true" className={styles["skeletons"]}>
        <Skeleton variant="block" height={140} />
        <Skeleton variant="block" height={96} />
      </div>
    );
  } else if (!digest.data) {
    body = (
      <EmptyState icon="list" title="Could not load the digest" body={errorMessage(digest.error)} />
    );
  } else {
    body = (
      <DigestView
        digest={digest.data}
        today={todayIn(nowMs, digest.data.timezone)}
        dogs={dogs.data?.dogs ?? []}
        cameraName={cameraName}
        household={household.data?.[0]}
      />
    );
  }

  return (
    <div className={styles["page"]}>
      <h1 className={styles["title"]}>Daily digest</h1>
      {body}
    </div>
  );
}
