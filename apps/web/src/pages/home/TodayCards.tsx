// "Today at a glance" (docs/ui-design.md 3 item 3): one compact card per dog, household cards
// (barking, people, other animals), the data quality and a today-by-hour MiniBars strip. Each
// card opens the events behind it (pages/stats/links.ts). No chart library: this is eager.
import {
  type Dog,
  type QualityGrade,
  STATS_DOG_KEYS,
  type StatsDay,
  type StatsOverview,
} from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  Card,
  CardHeader,
  Chip,
  type ChipTone,
  EmptyState,
  MiniBars,
  RelativeTime,
  Skeleton,
} from "../../components/ui/index.js";
import { barkDayLink, dogDaysLink, type StatsLink } from "../stats/links.js";
import { StatsLinkTo } from "../stats/StatsLink.js";
import { localDayIn, localHourIn } from "../stats/stats-time.js";
import { formatDuration } from "../storage/format.js";
import styles from "./Home.module.css";

const QUALITY: Readonly<Record<QualityGrade, { label: string; tone: ChipTone }>> = {
  good: { label: "Good data", tone: "ok" },
  partial: { label: "Partial data", tone: "warn" },
  poor: { label: "Poor coverage", tone: "danger" },
  none: { label: "No data", tone: "neutral" },
};

const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);

export interface TodayCardsProps {
  overview: StatsOverview | undefined;
  /** The household row of today (hourly values); undefined while loading or without a rollup. */
  household: StatsDay | undefined;
  dogs: readonly Dog[];
  loading: boolean;
  error?: string | null | undefined;
  nowMs: number;
}

function StatCard({
  link,
  title,
  color,
  children,
}: {
  link: StatsLink;
  title: string;
  color?: string | undefined;
  children: ReactNode;
}) {
  return (
    <li className={styles["stat"]}>
      <StatsLinkTo link={link} className={styles["statLink"]}>
        <span className={styles["statTitle"]}>
          {color && <i className={styles["dot"]} style={{ background: color }} />}
          {title}
        </span>
        <span className={styles["statBody"]}>{children}</span>
      </StatsLinkTo>
    </li>
  );
}

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <span className={styles["figure"]}>
      <b className="num">{value}</b> {label}
    </span>
  );
}

const minutes = (ms: number) => Math.round(ms / 60_000);

export function TodayCards({ overview, household, dogs, loading, error, nowMs }: TodayCardsProps) {
  const header = (
    <CardHeader
      id="home-today-title"
      title="Today"
      action={
        <Link to="/stats" className={styles["headerLink"]}>
          Stats
        </Link>
      }
    />
  );
  if (loading) {
    return (
      <Card aria-labelledby="home-today-title" aria-busy="true">
        {header}
        <div className={styles["statsSkeleton"]}>
          <Skeleton variant="block" height={72} />
          <Skeleton variant="block" height={72} />
          <Skeleton variant="block" height={72} />
        </div>
      </Card>
    );
  }
  if (!overview) {
    return (
      <Card aria-labelledby="home-today-title">
        {header}
        <EmptyState icon="stats" title="No statistics yet" body={error ?? undefined} />
      </Card>
    );
  }

  const { day, household: hh, quality } = overview;
  const byId = new Map(dogs.map((dog) => [dog.id, dog]));
  const dogRows = overview.dogs.filter((row) => row.dogKey > 0);
  const isToday = localDayIn(nowMs, overview.timezone) === day;
  const hour = isToday ? localHourIn(nowMs, overview.timezone) : undefined;
  const look = QUALITY[quality.grade];

  return (
    <Card aria-labelledby="home-today-title">
      {header}
      <div className={styles["quality"]}>
        <Chip tone={look.tone} title={`Analysed ${Math.round((quality.analysed ?? 0) * 100)}%`}>
          {look.label + (quality.partial ? " *" : "")}
        </Chip>
        {overview.builtMs !== null && (
          <span className={styles["muted"]}>
            updated <RelativeTime at={overview.builtMs} />
          </span>
        )}
      </div>
      <ul className={styles["stats"]}>
        {dogRows.map((row) => {
          const dog = byId.get(row.dogKey);
          return (
            <StatCard
              key={row.dogKey}
              link={dogDaysLink(row.dogKey, day)}
              title={dog?.name ?? `Dog #${row.dogKey}`}
              color={dog?.color}
            >
              <Figure value={formatDuration(row.day.activeMs)} label="active" />
              <Figure value={formatDuration(row.day.restingMs)} label="resting" />
              <Figure value={String(row.day.barkEpisodes)} label="bark episodes" />
            </StatCard>
          );
        })}
        <StatCard link={barkDayLink(day)} title="Barking">
          <Figure value={String(hh.barkEpisodes)} label="episodes" />
          <Figure value={String(hh.barkCount)} label="barks" />
          {hh.longestBout && (
            <Figure value={formatDuration(hh.longestBout.durationMs)} label="longest" />
          )}
        </StatCard>
        <StatCard link={dogDaysLink(STATS_DOG_KEYS.person, day)} title="People">
          <Figure value={formatDuration(hh.personMs)} label="seen" />
        </StatCard>
        <StatCard link={dogDaysLink(STATS_DOG_KEYS.other, day)} title="Other animals">
          <Figure value={formatDuration(hh.otherAnimalMs)} label="seen" />
        </StatCard>
      </ul>
      {household && (
        <div className={styles["hourly"]}>
          <MiniBars
            title="Dog activity today by hour (minutes)"
            values={household.hourly.activeMs.map(minutes)}
            labels={HOUR_LABELS}
            {...(hour !== undefined && { highlight: hour })}
            formatValue={(v) => `${v} min`}
          />
          <MiniBars
            title="Bark episodes today by hour"
            values={household.hourly.barkEpisodes}
            labels={HOUR_LABELS}
            {...(hour !== undefined && { highlight: hour })}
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
    </Card>
  );
}
