// Barks hub (/barks, docs/ui-design.md 5.2): today's barking, the last 7 days and the busiest
// hours as MiniBars (no ECharts), barking per dog, the split by kind, recent episodes and the
// "Review N barks" call to action. Everything links into /events, /timeline or the stats page.
import {
  type BarkEpisodeSummary,
  STATS_DOG_KEYS,
  type StatsDay,
  type StatsOverview,
} from "@doggodash/shared/api";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import { queueBadge } from "../../components/nav/nav-items.js";
import { barkQueueCountQuery } from "../../components/nav/queue-counts.js";
import {
  Card,
  CardHeader,
  Chip,
  cx,
  EmptyState,
  Icon,
  MiniBars,
  RelativeTime,
  Skeleton,
} from "../../components/ui/index.js";
import { BARK_KIND_COLORS, BARK_KIND_LABELS } from "../audio-label/labels.js";
import { barkDayLink, boutLink } from "../stats/links.js";
import { statsDaysQuery, statsOverviewQuery } from "../stats/queries.js";
import { StatsLinkTo } from "../stats/StatsLink.js";
import { formatDuration } from "../storage/format.js";
import styles from "./Barks.module.css";
import { isEpisodeBlind } from "./held-out.js";
import {
  dogBarkRows,
  episodesPerDay,
  episodesPerHour,
  hourRangeLabel,
  kindShares,
  lastDays,
  sumEpisodes,
  topHours,
  weekdayLabel,
} from "./hub-math.js";
import { labelSpansQuery, RECENT_BARKS_LIMIT, recentBarksQuery } from "./queries.js";

const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => hourRangeLabel(h));

export function BarksHub() {
  const overview = useQuery(statsOverviewQuery(undefined));
  const today = overview.data?.day;
  const days = today ? lastDays(today) : [];
  const from = days[0];
  const week = useQuery({
    ...statsDaysQuery({
      from: from ?? "",
      to: today ?? "",
      dogKey: STATS_DOG_KEYS.household,
    }),
    enabled: today !== undefined,
  });

  return (
    <div className={styles["hub"]}>
      <header className={styles["hubHeader"]}>
        <h1>Barks</h1>
        <span className={styles["links"]}>
          <Link to="/stats" search={{ tab: "barks" }}>
            Full analysis
          </Link>
          <Link to="/audio/label">Label an hour (detailed)</Link>
        </span>
      </header>

      <ReviewCallToAction />

      {overview.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the bark statistics: {errorMessage(overview.error)}
        </p>
      )}

      <div className={styles["hubGrid"]}>
        <TodayCard overview={overview.data} />
        <WeekCard days={days} rows={week.data} loading={!week.data && !week.isError} />
        <HoursCard rows={week.data} />
        <KindsCard kinds={overview.data?.household.kinds} />
        <DogsCard overview={overview.data} days={days} />
        <RecentCard />
      </div>
    </div>
  );
}

function ReviewCallToAction() {
  const queue = useQuery(barkQueueCountQuery());
  const badge = queue.data ? queueBadge(queue.data.count, queue.data.hasMore) : null;
  if (!queue.isSuccess) return null;
  return (
    <Link className={styles["cta"]} to="/barks/review">
      <Icon name="wave" />
      <span className={styles["ctaText"]}>
        {badge ? `Review ${badge} barks` : "No barks waiting for review"}
      </span>
      <Icon name="chevron-right" />
    </Link>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className={styles["stat"]}>
      <dt>{label}</dt>
      <dd className="num">{value}</dd>
    </div>
  );
}

function TodayCard({ overview }: { overview: StatsOverview | undefined }) {
  if (!overview) {
    return (
      <Card>
        <CardHeader title="Today" />
        <Skeleton lines={3} />
      </Card>
    );
  }
  const h = overview.household;
  const bout = h.longestBout;
  return (
    <Card>
      <CardHeader title="Today" />
      <dl className={styles["stats"]}>
        <Stat label="Episodes" value={h.barkEpisodes} />
        <Stat label="Barks" value={h.barkCount} />
        <Stat label="Bark time" value={formatDuration(h.barkMs)} />
        <Stat label="Longest bout" value={bout ? formatDuration(bout.durationMs) : "-"} />
      </dl>
      {bout && (
        <StatsLinkTo className={styles["cardLink"]} link={boutLink(bout)}>
          Longest bout at <RelativeTime at={bout.startMs} />
        </StatsLinkTo>
      )}
    </Card>
  );
}

function WeekCard({
  days,
  rows,
  loading,
}: {
  days: readonly string[];
  rows: readonly StatsDay[] | undefined;
  loading: boolean;
}) {
  const values = episodesPerDay(rows ?? [], days);
  const labels = days.map(weekdayLabel);
  return (
    <Card>
      <CardHeader title="Last 7 days" subtitle="Bark episodes per day" />
      {loading ? (
        <Skeleton variant="block" height={48} />
      ) : (
        <>
          <MiniBars
            values={values}
            labels={labels}
            highlight={values.length - 1}
            title="Bark episodes per day, last 7 days"
          />
          <ul className={styles["dayLinks"]} aria-label="Barks per day">
            {days.map((day, i) => (
              <li key={day}>
                <StatsLinkTo link={barkDayLink(day)}>
                  <span>{labels[i]}</span>
                  <span className="num">{values[i]}</span>
                </StatsLinkTo>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function HoursCard({ rows }: { rows: readonly StatsDay[] | undefined }) {
  const perHour = episodesPerHour(rows ?? []);
  const top = topHours(perHour);
  return (
    <Card>
      <CardHeader title="Busiest hours" subtitle="Last 7 days" />
      {rows ? (
        <>
          <MiniBars
            values={perHour}
            labels={HOUR_LABELS}
            {...(top[0] && { highlight: top[0].hour })}
            title="Bark episodes per hour, last 7 days"
          />
          {top.length > 0 ? (
            <ol className={styles["topHours"]} aria-label="Top hours">
              {top.map((t) => (
                <li key={t.hour}>
                  Most barking {hourRangeLabel(t.hour)}{" "}
                  <span className={cx(styles["muted"], "num")}>({t.episodes})</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className={styles["muted"]}>No barking in the last 7 days.</p>
          )}
        </>
      ) : (
        <Skeleton variant="block" height={48} />
      )}
    </Card>
  );
}

function KindsCard({ kinds }: { kinds: StatsOverview["household"]["kinds"] | undefined }) {
  if (!kinds) return null;
  const shares = kindShares(kinds);
  const any = shares.some((s) => s.ms > 0);
  return (
    <Card>
      <CardHeader title="Kinds today" />
      {any ? (
        <>
          <svg
            className={styles["kindBar"]}
            viewBox="0 0 100 10"
            preserveAspectRatio="none"
            role="img"
            aria-label="Bark time by kind today"
          >
            {
              shares.reduce<{ x: number; rects: ReactNode[] }>(
                (acc, s) => {
                  if (s.share > 0) {
                    acc.rects.push(
                      <rect
                        key={s.kind}
                        x={acc.x}
                        y={0}
                        width={s.share * 100}
                        height={10}
                        fill={BARK_KIND_COLORS[s.kind]}
                      />,
                    );
                  }
                  acc.x += s.share * 100;
                  return acc;
                },
                { x: 0, rects: [] },
              ).rects
            }
          </svg>
          <ul className={styles["legend"]} aria-label="Kinds">
            {shares.map((s) => (
              <li key={s.kind}>
                <Chip color={BARK_KIND_COLORS[s.kind]}>
                  {BARK_KIND_LABELS[s.kind]} {formatDuration(s.ms)}
                </Chip>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className={styles["muted"]}>No barking today.</p>
      )}
    </Card>
  );
}

function DogsCard({
  overview,
  days,
}: {
  overview: StatsOverview | undefined;
  days: readonly string[];
}) {
  const dogs = useQuery(dogsQuery());
  const rows = overview ? dogBarkRows(overview.dogs, dogs.data?.dogs ?? []) : [];
  const from = days[0];
  const to = days.at(-1);
  const weeks = useQueries({
    queries: rows.map((r) => ({
      ...statsDaysQuery({ from: from ?? "", to: to ?? "", dogKey: r.dogKey }),
      enabled: from !== undefined && to !== undefined,
    })),
  });
  if (!overview) return null;
  return (
    <Card>
      <CardHeader title="Per dog" subtitle="Bark episodes today / last 7 days" />
      {rows.length === 0 ? (
        <p className={styles["muted"]}>No barking linked to a dog yet.</p>
      ) : (
        <ul className={styles["dogRows"]} aria-label="Barking per dog">
          {rows.map((r, i) => {
            const week = weeks[i]?.data;
            return (
              <li key={r.dogKey} className={cx(r.grey && styles["grey"])}>
                <span
                  className={styles["dogDot"]}
                  style={r.color ? { background: r.color } : undefined}
                  aria-hidden
                />
                <span className={styles["dogName"]}>{r.title}</span>
                <span className="num">
                  {r.todayEpisodes} / {week ? sumEpisodes(week) : "…"}
                </span>
                <span className={cx(styles["muted"], "num")}>{formatDuration(r.todayMs)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function RecentCard() {
  const recent = useQuery(recentBarksQuery());
  const cameras = useQuery(camerasQuery());
  const spans = useQuery(labelSpansQuery());
  // Blind until the spans are known: a held-out episode never shows its detected kind.
  const blind = (e: BarkEpisodeSummary) =>
    isEpisodeBlind(e, spans.isSuccess ? spans.data : undefined);
  const cameraName = (cameraId: string) =>
    cameras.data?.find((c) => c.id === cameraId)?.name ?? cameraId;
  const items = (recent.data?.items ?? [])
    .filter((e) => e.duplicateOfId === null)
    .slice(0, RECENT_BARKS_LIMIT);
  return (
    <Card className={styles["wide"]}>
      <CardHeader
        title="Recent barks"
        action={
          <Link to="/events" search={{ tab: "barks" }}>
            All
          </Link>
        }
      />
      {recent.isError ? (
        <p role="alert" className={styles["error"]}>
          Could not load the barks: {errorMessage(recent.error)}
        </p>
      ) : !recent.data ? (
        <Skeleton lines={3} />
      ) : items.length === 0 ? (
        <EmptyState icon="wave" title="No barks yet" />
      ) : (
        <ul className={styles["recent"]} aria-label="Recent barks">
          {items.map((e) => {
            const hidden = blind(e);
            return (
              <li key={e.id}>
                <RecentRow episodeId={hidden ? null : e.id}>
                  <span
                    className={styles["recentThumb"]}
                    style={hidden ? undefined : { color: BARK_KIND_COLORS[e.kind] }}
                    aria-hidden
                  >
                    <Icon name="wave" />
                  </span>
                  <span className={styles["recentMain"]}>
                    <span className={styles["recentTitle"]}>
                      {hidden ? "Bark (blind review)" : BARK_KIND_LABELS[e.kind]} ·{" "}
                      {cameraName(e.cameraId)}
                    </span>
                    <span className={cx(styles["muted"], "num")}>
                      {e.endMs === null ? (
                        <span className={styles["live"]}>live</span>
                      ) : (
                        formatDuration(e.endMs - e.startMs)
                      )}
                      {!hidden && e.barkCount !== null && ` · ${e.barkCount} barks`} ·{" "}
                      <RelativeTime at={e.startMs} />
                    </span>
                  </span>
                </RecentRow>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/**
 * A recent-bark row: a link to the episode drawer, or (blind, `episodeId` null) a plain row. The
 * drawer and the timeline show the detected kind and confidence, so a held-out episode links
 * nowhere (the review queue shows it blind).
 */
function RecentRow({ episodeId, children }: { episodeId: number | null; children: ReactNode }) {
  if (episodeId === null) {
    return <div className={styles["recentRow"]}>{children}</div>;
  }
  return (
    <Link
      to="/events"
      search={{ tab: "barks", episode: episodeId }}
      className={styles["recentRow"]}
    >
      {children}
    </Link>
  );
}
