// Barks tab: the bark calendar of the range (year view), the day x hour heatmap, the longest
// bouts, bark kinds and the share of barking attributed to each dog. Every cell, bout and row
// opens the episodes or clip behind it; listening coverage sits beside the numbers and the
// last day's barking carries its anomaly chip.
import { STATS_DOG_KEYS, STATS_MAX_DAYS } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery, keyedDogs } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import { useChartHeight } from "../../components/charts/chart-height.js";
import { seriesPalette, useChartTokens } from "../../components/charts/chart-theme.js";
import { EChart } from "../../components/charts/EChart.js";
import local from "./BarksPlaces.module.css";
import {
  attributionRows,
  barkCalendarOption,
  barkPointDay,
  barksGrade,
  boutRows,
  dayHourHeight,
  dayHourOption,
  kindRows,
  lastDayBarkFlag,
  rangeDays,
  type ShareRow,
  shareBarOption,
  shareRowAt,
  totalBarkMs,
} from "./barks-math.js";
import { FlagChip } from "./FlagChip.js";
import { barkDayLink } from "./links.js";
import { formatDuration } from "./overview-math.js";
import { coverageNotice, QUALITY_LABELS } from "./QualityChip.js";
import { statsBarkCalendarQuery, statsOverviewQuery } from "./queries.js";
import styles from "./Stats.module.css";
import { StatsLinkTo, useOpenStatsLink } from "./StatsLink.js";
import { patchStatsSearch, type StatsTabZoneProps, statsRange } from "./stats-search.js";
import { localDayIn } from "./stats-time.js";

export function BarksTab({ search, onSearchChange, timeZone }: StatsTabZoneProps) {
  const calendarHeight = useChartHeight(160);
  const tokens = useChartTokens();
  const dogs = useQuery(dogsQuery());
  const cameras = useQuery(camerasQuery());
  const { from, to } = statsRange(search, localDayIn(Date.now(), timeZone), STATS_MAX_DAYS);
  const dogKey = search.dog ?? STATS_DOG_KEYS.household;
  const calendar = useQuery(statsBarkCalendarQuery({ from, to, dogKey }));
  const overview = useQuery(statsOverviewQuery(to));
  const open = useOpenStatsLink();

  const data = calendar.data;
  const dogList = dogs.data?.dogs ?? [];
  const colors = useMemo(
    () => ({ low: tokens.surface2, high: tokens.warn, text: tokens.textMuted }),
    [tokens],
  );
  const calendarOption = useMemo(
    () => (data ? barkCalendarOption(data.days, from, to, colors) : null),
    [data, from, to, colors],
  );
  const dayHour = useMemo(
    () => (data ? dayHourOption(data.days, from, to, colors) : null),
    [data, from, to, colors],
  );
  const bouts = useMemo(() => (data ? boutRows(data.longest, dogKey) : []), [data, dogKey]);
  const kinds = useMemo(() => (data ? kindRows(data.kinds, from, to) : []), [data, from, to]);
  const attribution = useMemo(
    () =>
      data
        ? attributionRows(
            data.attribution,
            dogKey === STATS_DOG_KEYS.household ? totalBarkMs(data.days) : null,
            dogList,
            from,
            to,
          )
        : [],
    [data, dogKey, dogList, from, to],
  );
  const lastDay = overview.data ? lastDayBarkFlag(overview.data, dogKey) : null;
  const quality = data ? barksGrade(data.days) : null;
  const notice = quality ? coverageNotice(quality.grade) : null;

  const onDayClick = useCallback(
    (point: unknown) => {
      const day = barkPointDay(point);
      if (day) open(barkDayLink(day));
    },
    [open],
  );

  const cameraName = (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id;
  const set = (patch: Parameters<typeof patchStatsSearch>[1]) =>
    onSearchChange(patchStatsSearch(search, patch));

  return (
    <div className={styles["tab"]}>
      <div className={styles["toolbar"]}>
        <label>
          From
          <input
            type="date"
            value={from}
            max={to}
            onChange={(e) => set({ from: e.target.value || undefined })}
          />
        </label>
        <label>
          To
          <input
            type="date"
            value={to}
            min={from}
            onChange={(e) => set({ to: e.target.value || undefined })}
          />
        </label>
        <label>
          Dog
          <select
            value={search.dog === undefined ? "" : String(search.dog)}
            onChange={(e) =>
              set({ dog: e.target.value === "" ? undefined : Number(e.target.value) })
            }
          >
            <option value="">All dogs</option>
            {keyedDogs(dogList).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
            <option value={STATS_DOG_KEYS.unknown}>Unknown dog</option>
            <option value={STATS_DOG_KEYS.hidden}>Hidden (blind review)</option>
          </select>
        </label>
        <span className={styles["muted"]}>Up to {STATS_MAX_DAYS} days</span>
        {quality && (
          <span
            className={`${styles["chip"]} ${styles[`quality-${quality.grade}`]}`}
            title={quality.title}
          >
            {QUALITY_LABELS[quality.grade]}
          </span>
        )}
        {lastDay && (
          <span className={styles["muted"]}>
            Barking on {lastDay.day}: {formatDuration(lastDay.barkMs)}{" "}
            <FlagChip flags={lastDay.flags} format={formatDuration} />
          </span>
        )}
      </div>

      {calendar.isError && (
        <p className={styles["error"]} role="alert">
          {errorMessage(calendar.error)}
        </p>
      )}
      {calendar.isPending && <p className={styles["muted"]}>Loading…</p>}
      {data && calendarOption && dayHour && (
        <>
          <section className={styles["panel"]} aria-label="Bark calendar">
            <header className={styles["panelHeader"]}>
              <h2>Bark calendar</h2>
              <span className={styles["muted"]}>
                {formatDuration(totalBarkMs(data.days))} in all
              </span>
            </header>
            <div className={styles["chartBox"]}>
              <EChart
                option={calendarOption}
                height={calendarHeight}
                ariaLabel={`Barking per day from ${from} to ${to}`}
                onPointClick={onDayClick}
              />
              {notice && <div className={styles["overlay"]}>{notice}</div>}
            </div>
            <p className={styles["muted"]}>
              Darker days had more barking. Click a day to open its bark episodes.
            </p>
          </section>

          <section className={styles["panel"]} aria-label="Barking by hour">
            <header className={styles["panelHeader"]}>
              <h2>Barking by day and hour</h2>
            </header>
            <div className={styles["chartBox"]}>
              <EChart
                option={dayHour}
                height={dayHourHeight(rangeDays(from, to).length)}
                ariaLabel={`Barking by day and hour from ${from} to ${to}`}
                onPointClick={onDayClick}
              />
              {notice && <div className={styles["overlay"]}>{notice}</div>}
            </div>
          </section>

          <div className={local["grid2"]}>
            <section className={styles["panel"]} aria-label="Longest bouts">
              <header className={styles["panelHeader"]}>
                <h2>Longest bouts</h2>
              </header>
              {bouts.length === 0 ? (
                <p className={styles["muted"]}>No bouts in this range.</p>
              ) : (
                <ol className={local["list"]}>
                  {bouts.map((b) => (
                    <li key={b.key} className={local["listRow"]}>
                      <StatsLinkTo link={b.link}>{formatDuration(b.durationMs)}</StatsLinkTo>
                      <span className={local["muted"]}>
                        {new Date(b.startMs).toLocaleString(undefined, { timeZone })} ·{" "}
                        {cameraName(b.cameraId)}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <section className={styles["panel"]} aria-label="Bark kinds">
              <header className={styles["panelHeader"]}>
                <h2>Kinds</h2>
              </header>
              <ShareBlock
                rows={kinds}
                name="Barking"
                empty="No barking in this range."
                palette={seriesPalette(tokens)}
                grey={tokens.textMuted}
              />
            </section>
          </div>

          <section className={styles["panel"]} aria-label="Attribution">
            <header className={styles["panelHeader"]}>
              <h2>Who barked</h2>
            </header>
            <ShareBlock
              rows={attribution}
              name="Barking"
              empty="No barking attributed in this range."
              palette={seriesPalette(tokens)}
              grey={tokens.textMuted}
            />
            <p className={styles["muted"]}>
              Attribution needs a dog track on camera at the time; the rest is unattributed.
            </p>
          </section>
        </>
      )}
    </div>
  );
}

/** A 100% bar of share rows with a linked list below it. */
function ShareBlock({
  rows,
  name,
  empty,
  palette,
  grey,
}: {
  rows: ShareRow[];
  name: string;
  empty: string;
  palette: string[];
  grey: string;
}) {
  const open = useOpenStatsLink();
  const option = useMemo(
    () => shareBarOption(rows, palette, grey, name),
    [rows, palette, grey, name],
  );
  const onPointClick = useCallback(
    (data: unknown) => {
      const row = shareRowAt(rows, data);
      if (row) open(row.link);
    },
    [rows, open],
  );
  if (rows.length === 0) return <p className={styles["muted"]}>{empty}</p>;
  return (
    <>
      <EChart
        option={option}
        height={32}
        ariaLabel={`${name} by share`}
        onPointClick={onPointClick}
      />
      <ul className={local["list"]}>
        {rows.map((r) => (
          <li key={r.key} className={local["listRow"]}>
            <StatsLinkTo link={r.link}>{r.label}</StatsLinkTo>
            <span>
              {formatDuration(r.ms)}{" "}
              <span className={local["muted"]}>({Math.round(r.share * 100)}%)</span>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
