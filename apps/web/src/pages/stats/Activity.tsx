// Activity tab: the minute series of a range (up to 31 days) as stacked visible / resting /
// active areas with the analysed coverage shaded and the usual active level dashed, and a
// clock-face polar bar of active time by hour. A click on the series opens the clip at that
// moment (one camera) or the dog's events of that day (all cameras).
import { STATS_DOG_KEYS } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery, keyedDogs } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import { useChartHeight } from "../../components/charts/chart-height.js";
import { useChartTokens } from "../../components/charts/chart-theme.js";
import { EChart } from "../../components/charts/EChart.js";
import { UPlotChart } from "../../components/charts/UPlotChart.js";
import {
  ACTIVITY_MAX_DAYS,
  activeByHour,
  activityData,
  activityPlotOptions,
  bucketAt,
  daysWindow,
  hourPolarOption,
  rangeMs,
  splitDays,
  usualByHour,
} from "./activity-math.js";
import { dogDaysLink, seriesPointLink } from "./links.js";
import { coverageNotice, QUALITY_LABELS, rangeGrade } from "./QualityChip.js";
import { statsDaysQuery, statsSeriesQuery } from "./queries.js";
import styles from "./Stats.module.css";
import { useOpenStatsLink } from "./StatsLink.js";
import { patchStatsSearch, type StatsTabZoneProps, statsRange } from "./stats-search.js";
import { localDayIn } from "./stats-time.js";

export function ActivityTab({ search, onSearchChange, timeZone }: StatsTabZoneProps) {
  const lineHeight = useChartHeight(280);
  const polarHeight = useChartHeight(300);
  const tokens = useChartTokens();
  const dogs = useQuery(dogsQuery());
  const cameras = useQuery(camerasQuery());
  const { from, to } = statsRange(search, localDayIn(Date.now(), timeZone), ACTIVITY_MAX_DAYS);
  const { fromMs, toMs } = rangeMs(from, to, timeZone);
  const dogKey = search.dog;
  const camera = search.camera;

  const series = useQuery(statsSeriesQuery({ from: fromMs, to: toMs, dogKey, camera }));
  const days = useQuery(
    statsDaysQuery({ ...daysWindow(from, to), dogKey: dogKey ?? STATS_DOG_KEYS.household, camera }),
  );
  const split = useMemo(() => splitDays(days.data ?? [], from), [days.data, from]);
  const cameraCount =
    camera !== undefined ? 1 : (cameras.data?.filter((c) => c.enabled).length ?? 1);

  const dog =
    dogKey !== undefined && dogKey > 0 ? dogs.data?.dogs.find((d) => d.id === dogKey) : undefined;
  const color = dog?.color ?? tokens.accent;
  const opts = useMemo(
    () =>
      activityPlotOptions(
        {
          visible: tokens.textMuted,
          resting: tokens.ok,
          active: color,
          usual: tokens.warn,
          coverage: tokens.accent,
        },
        timeZone,
      ),
    [tokens, color, timeZone],
  );
  const usual = useMemo(() => usualByHour(split.history), [split.history]);
  const data = useMemo(
    () => (series.data ? activityData(series.data, usual, cameraCount, timeZone) : null),
    [series.data, usual, cameraCount, timeZone],
  );
  const polar = useMemo(
    () => hourPolarOption(activeByHour(split.range), color),
    [split.range, color],
  );

  const open = useOpenStatsLink();
  const step = series.data?.step;
  const t = series.data?.t;
  const onCursorClick = useCallback(
    (x: number, idx: number | null) => {
      if (!t || step === undefined) return;
      open(
        seriesPointLink(
          { tSeconds: bucketAt(t, x, idx, step), dogKey, cameraId: camera },
          timeZone,
        ),
      );
    },
    [open, t, step, dogKey, camera, timeZone],
  );
  const onHourClick = useCallback(
    () => open(dogDaysLink(dogKey, from, to)),
    [open, dogKey, from, to],
  );

  const qualities = split.range.map((d) => d.quality);
  const grade = rangeGrade(qualities);
  const notice = days.data ? coverageNotice(grade) : null;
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
            value={dogKey === undefined ? "" : String(dogKey)}
            onChange={(e) =>
              set({ dog: e.target.value === "" ? undefined : Number(e.target.value) })
            }
          >
            <option value="">All dogs</option>
            {keyedDogs(dogs.data?.dogs).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
            <option value={STATS_DOG_KEYS.unknown}>Unknown dog</option>
            <option value={STATS_DOG_KEYS.hidden}>Hidden (blind review)</option>
          </select>
        </label>
        <label>
          Camera
          <select
            value={camera ?? ""}
            onChange={(e) => set({ camera: e.target.value || undefined })}
          >
            <option value="">All cameras</option>
            {(cameras.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <span className={styles["muted"]}>Up to {ACTIVITY_MAX_DAYS} days</span>
      </div>

      <section className={styles["panel"]} aria-label="Activity over time">
        <header className={styles["panelHeader"]}>
          <h2>Visible, resting and active time</h2>
          {days.data && (
            <span
              className={`${styles["chip"]} ${styles[`quality-${grade}`]}`}
              title="Mean analysed share of the range's days"
            >
              {QUALITY_LABELS[grade]}
            </span>
          )}
        </header>
        {series.isError && (
          <p className={styles["error"]} role="alert">
            {errorMessage(series.error)}
          </p>
        )}
        {series.isPending && <p className={styles["muted"]}>Loading…</p>}
        {data && (
          <div className={styles["chartBox"]}>
            <UPlotChart
              data={data}
              opts={opts}
              height={lineHeight}
              ariaLabel={`Visible, resting and active minutes from ${from} to ${to}`}
              onCursorClick={onCursorClick}
            />
            {notice && <div className={styles["overlay"]}>{notice}</div>}
          </div>
        )}
        <p className={styles["muted"]}>
          Shaded: share of camera time analysed. Dashed: usual active time for the hour (median of
          the {split.history.length} earlier days). Drag to zoom, click to open the{" "}
          {camera !== undefined ? "clip at that moment" : "events of that day"}.
        </p>
      </section>

      <section className={styles["panel"]} aria-label="Active by hour">
        <header className={styles["panelHeader"]}>
          <h2>Active time by hour of day</h2>
        </header>
        {days.isError && (
          <p className={styles["error"]} role="alert">
            {errorMessage(days.error)}
          </p>
        )}
        <div className={styles["chartBox"]}>
          <EChart
            option={polar}
            height={polarHeight}
            ariaLabel={`Active time by hour of day from ${from} to ${to}`}
            onPointClick={onHourClick}
          />
          {notice && <div className={styles["overlay"]}>{notice}</div>}
        </div>
      </section>
    </div>
  );
}
