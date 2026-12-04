// Overview tab: one card per dog for a local day (visible/active/resting time, rest ratio,
// longest rest, first/last activity, distance, barking), each value with its anomaly chip and
// the day's data quality; grey cards for unknown and hidden tracks; the household card; and a
// 28-day sparkline per card with the usual band. Every value links to the events behind it.
import type { Quality, StatsMetric } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import { useChartTokens } from "../../components/charts/chart-theme.js";
import { EChart } from "../../components/charts/EChart.js";
import { FlagChip } from "./FlagChip.js";
import { dogDaysLink } from "./links.js";
import {
  type CardRow,
  householdCard,
  METRIC_LABELS,
  metricFormat,
  type OverviewCard,
  overviewCards,
  sparklineOption,
  sparkPointDay,
  sparkPoints,
  sparkRange,
} from "./overview-math.js";
import { coverageNotice, QualityChip, rangeGrade } from "./QualityChip.js";
import { statsDaysQuery, statsOverviewQuery } from "./queries.js";
import styles from "./Stats.module.css";
import { StatsLinkTo, useOpenStatsLink } from "./StatsLink.js";
import { addDays, patchStatsSearch, type StatsTabProps } from "./stats-search.js";

export function OverviewTab({ search, onSearchChange }: StatsTabProps) {
  const overview = useQuery(statsOverviewQuery(search.day));
  const dogs = useQuery(dogsQuery());
  const cameras = useQuery(camerasQuery());
  const data = overview.data;
  const cards = useMemo(
    () => (data ? [...overviewCards(data, dogs.data?.dogs ?? []), householdCard(data)] : []),
    [data, dogs.data],
  );
  const cameraName = (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id;
  const setDay = (day: string | undefined) => onSearchChange(patchStatsSearch(search, { day }));

  return (
    <div className={styles["tab"]}>
      <div className={styles["toolbar"]}>
        <label>
          Day
          <input
            type="date"
            value={data?.day ?? search.day ?? ""}
            onChange={(e) => setDay(e.target.value || undefined)}
          />
        </label>
        <button
          type="button"
          disabled={!data}
          onClick={() => data && setDay(addDays(data.day, -1))}
        >
          Previous day
        </button>
        <button
          type="button"
          disabled={!data || search.day === undefined}
          onClick={() => data && setDay(addDays(data.day, 1))}
        >
          Next day
        </button>
        <button type="button" disabled={search.day === undefined} onClick={() => setDay(undefined)}>
          Today
        </button>
        {data && (
          <span className={styles["muted"]}>
            Days run midnight to midnight in {data.timezone}
            {data.builtMs === null ? " · not built yet" : ""}
          </span>
        )}
      </div>

      {overview.isPending && <p className={styles["muted"]}>Loading statistics…</p>}
      {overview.isError && (
        <p className={styles["error"]} role="alert">
          {errorMessage(overview.error)}
        </p>
      )}
      {data && (
        <>
          <div className={styles["qualityBar"]}>
            <span>Whole day:</span>
            <QualityChip quality={data.quality} />
            <QualityChip quality={data.quality} basis="audio" />
            {data.cameras.map((c) => (
              <span key={c.cameraId} className={styles["cameraQuality"]}>
                {cameraName(c.cameraId)} <QualityChip quality={c.quality} />
              </span>
            ))}
          </div>
          {coverageNotice(data.quality.grade) && (
            <p className={styles["notice"]} role="status">
              {coverageNotice(data.quality.grade)}
            </p>
          )}
          {cards.length === 1 && (
            <p className={styles["muted"]}>
              No dog was seen on this day.{" "}
              <StatsLinkTo link={dogDaysLink(undefined, data.day)}>Open its events</StatsLinkTo>
            </p>
          )}
          <ul className={styles["cards"]} aria-label="Dogs">
            {cards.map((card) => (
              <li key={card.dogKey}>
                <DogCard card={card} day={data.day} quality={data.quality} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function DogCard({ card, day, quality }: { card: OverviewCard; day: string; quality: Quality }) {
  const tokens = useChartTokens();
  const [metric, setMetric] = useState<StatsMetric>(card.sparkMetrics[0] ?? "visibleMs");
  const range = sparkRange(day);
  const days = useQuery(statsDaysQuery({ ...range, dogKey: card.dogKey }));
  const row = card.rows.find((r) => r.metric === metric);
  const color = card.color ?? (card.grey ? tokens.textMuted : tokens.accent);
  const option = useMemo(
    () =>
      sparklineOption(
        sparkPoints(days.data ?? [], metric, range.from, range.to),
        metric,
        color,
        row?.flags,
      ),
    [days.data, metric, range.from, range.to, color, row?.flags],
  );
  const open = useOpenStatsLink();
  const onPointClick = useCallback(
    (data: unknown) => {
      const clicked = sparkPointDay(data);
      if (clicked) open(dogDaysLink(card.dogKey, clicked));
    },
    [open, card.dogKey],
  );
  const notice = days.data
    ? coverageNotice(
        rangeGrade(
          days.data.map((d) => d.quality),
          row?.basis ?? "vision",
        ),
      )
    : null;

  return (
    <article
      className={`${styles["card"]} ${card.grey ? styles["grey"] : ""}`}
      style={card.color ? { borderTopColor: card.color } : undefined}
      aria-label={card.title}
    >
      <header className={styles["cardHeader"]}>
        <h2>{card.title}</h2>
        <QualityChip quality={quality} />
      </header>
      <dl className={styles["rows"]}>
        {card.rows.map((r) => (
          <Row key={r.key} row={r} quality={quality} />
        ))}
      </dl>
      {card.sparkMetrics.length > 0 && (
        <div className={styles["spark"]}>
          <label>
            Last 28 days
            <select value={metric} onChange={(e) => setMetric(e.target.value as StatsMetric)}>
              {card.sparkMetrics.map((m) => (
                <option key={m} value={m}>
                  {METRIC_LABELS[m]}
                </option>
              ))}
            </select>
          </label>
          <div className={styles["chartBox"]}>
            <EChart
              option={option}
              height={64}
              ariaLabel={`${card.title}: ${METRIC_LABELS[metric]}, last 28 days`}
              onPointClick={onPointClick}
            />
            {notice && <div className={styles["overlay"]}>{notice}</div>}
          </div>
        </div>
      )}
    </article>
  );
}

function Row({ row, quality }: { row: CardRow; quality: Quality }) {
  return (
    <div className={styles["row"]}>
      <dt title={row.hint}>{row.label}</dt>
      <dd>
        {row.link ? <StatsLinkTo link={row.link}>{row.value}</StatsLinkTo> : row.value}
        {row.flags && row.metric && (
          <FlagChip flags={row.flags} format={metricFormat(row.metric)} />
        )}
        {row.metric && row.basis === "audio" && <QualityChip quality={quality} basis="audio" />}
      </dd>
    </div>
  );
}
