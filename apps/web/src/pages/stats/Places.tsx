// Places tab: where the dogs spend their time on one camera preset (the 64 x 36 heat grid drawn
// over the preset's snapshot when the server has one), the zones with time, visits and mean
// dwell, the zone-to-zone moves, and the household's together time (dogs together, a dog with
// a person, the pairs of the last day). Every cell, row and bar opens the events behind it.
// Phones get the range fields in a bottom sheet behind a "Filters" button and the zone table
// as one card per zone (CSS, from the cells' data-label).
import { STATS_DOG_KEYS, STATS_PLACES_MAX_DAYS } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { dogsQuery, keyedDogs } from "../../api/dogs.js";
import { camerasQuery } from "../../api/queries.js";
import { useChartHeight } from "../../components/charts/chart-height.js";
import { useChartTokens } from "../../components/charts/chart-theme.js";
import { EChart } from "../../components/charts/EChart.js";
import { Button, Sheet } from "../../components/ui/index.js";
import local from "./BarksPlaces.module.css";
import { FlagChip } from "./FlagChip.js";
import { formatDuration } from "./overview-math.js";
import {
  type HeatPreset,
  heatDogKey,
  heatNotice,
  heatOption,
  heatPointLink,
  heatSnapshotUrl,
  pairRows,
  pickPreset,
  presetOptions,
  type TransitionCell,
  togetherOption,
  togetherPointLink,
  togetherPoints,
  togetherTotals,
  transitionLink,
  transitionMatrix,
  transitionsHeight,
  transitionsOption,
  zoneRows,
} from "./places-math.js";
import { coverageNotice, QUALITY_LABELS, QualityChip, rangeGrade } from "./QualityChip.js";
import { statsDaysQuery, statsHeatQuery, statsOverviewQuery, statsZonesQuery } from "./queries.js";
import styles from "./Stats.module.css";
import { StatsLinkTo, useOpenStatsLink } from "./StatsLink.js";
import { patchStatsSearch, type StatsTabZoneProps, statsRange } from "./stats-search.js";
import { localDayIn } from "./stats-time.js";

export function PlacesTab({ search, onSearchChange, timeZone }: StatsTabZoneProps) {
  const heatHeight = useChartHeight(200);
  const tokens = useChartTokens();
  const dogs = useQuery(dogsQuery());
  const cameras = useQuery(camerasQuery());
  const { from, to } = statsRange(search, localDayIn(Date.now(), timeZone), STATS_PLACES_MAX_DAYS);
  const camera = search.camera ?? cameras.data?.[0]?.id;
  const period = search.period ?? "all";
  const dogKey = search.dog ?? STATS_DOG_KEYS.household;
  const open = useOpenStatsLink();
  const [filtersOpen, setFiltersOpen] = useState(false);

  // The presets with data are only known from a heat answer; remember them per camera so an
  // unset preset can default to the one with the most days.
  const [known, setKnown] = useState<{ camera: string; presets: HeatPreset[] } | null>(null);
  const presets = known !== null && known.camera === camera ? known.presets : [];
  const preset = pickPreset(search.preset, presets);

  const heatKey = heatDogKey(dogKey);
  const heat = useQuery({
    ...statsHeatQuery({ camera: camera ?? "", preset, from, to, period, dogKey: heatKey.dogKey }),
    enabled: camera !== undefined,
  });
  useEffect(() => {
    if (heat.data && camera !== undefined) setKnown({ camera, presets: heat.data.presets });
  }, [heat.data, camera]);

  const zones = useQuery(statsZonesQuery({ from, to, dogKey }));
  const household = useQuery(statsDaysQuery({ from, to, dogKey: STATS_DOG_KEYS.household }));
  const overview = useQuery(statsOverviewQuery(to));

  const snapshotUrl = camera !== undefined ? heatSnapshotUrl(camera, preset) : null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const overImage = snapshotUrl !== null && failedUrl !== snapshotUrl;

  const heatColors = useMemo(() => ({ low: tokens.accent, high: tokens.danger }), [tokens]);
  const heatChart = useMemo(
    () => (heat.data ? heatOption(heat.data, heatColors, overImage, heat.data.days) : null),
    [heat.data, heatColors, overImage],
  );
  const onHeatClick = useCallback(() => {
    if (camera !== undefined) open(heatPointLink(camera, from, to));
  }, [open, camera, from, to]);

  const zoneList = useMemo(
    () => (zones.data ? zoneRows(zones.data.zones, search.camera, from, to) : []),
    [zones.data, search.camera, from, to],
  );
  const matrix = useMemo(
    () => (zones.data ? transitionMatrix(zones.data, search.camera) : null),
    [zones.data, search.camera],
  );
  const matrixColors = useMemo(() => ({ low: tokens.surface2, high: tokens.accent }), [tokens]);
  const matrixChart = useMemo(
    () => (matrix && matrix.cells.length > 0 ? transitionsOption(matrix, matrixColors) : null),
    [matrix, matrixColors],
  );
  const onMoveClick = useCallback(
    (data: unknown) => {
      const cell = data as TransitionCell | null;
      if (cell && typeof cell.toZoneId === "number") open(transitionLink(cell, from, to));
    },
    [open, from, to],
  );

  const points = useMemo(
    () => togetherPoints(household.data ?? [], from, to),
    [household.data, from, to],
  );
  const totals = togetherTotals(points);
  const togetherChart = useMemo(
    () => togetherOption(points, { togetherMs: tokens.accent, dogPersonMs: tokens.ok }),
    [points, tokens],
  );
  const onTogetherClick = useCallback(
    (data: unknown) => {
      const link = togetherPointLink(data);
      if (link) open(link);
    },
    [open],
  );
  const visionGrade = household.data ? rangeGrade(household.data.map((d) => d.quality)) : null;
  const visionNotice = visionGrade ? coverageNotice(visionGrade) : null;
  const pairs = useMemo(
    () =>
      overview.data
        ? pairRows(overview.data.household.pairs, dogs.data?.dogs ?? [], overview.data.day)
        : [],
    [overview.data, dogs.data],
  );

  const cameraName = (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id;
  const set = (patch: Parameters<typeof patchStatsSearch>[1]) =>
    onSearchChange(patchStatsSearch(search, patch));

  const controls = (
    <>
      <label>
        Camera
        <select value={camera ?? ""} onChange={(e) => set({ camera: e.target.value || undefined })}>
          {(cameras.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Preset
        <select value={preset} onChange={(e) => set({ preset: Number(e.target.value) })}>
          {presetOptions(presets, preset).map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Period
        <select
          value={period}
          onChange={(e) => {
            const v = e.target.value;
            set({ period: v === "day" || v === "night" ? v : undefined });
          }}
        >
          <option value="all">Whole day</option>
          <option value="day">Day</option>
          <option value="night">Night</option>
        </select>
      </label>
      <label>
        Dog
        <select
          value={search.dog === undefined ? "" : String(search.dog)}
          onChange={(e) => set({ dog: e.target.value === "" ? undefined : Number(e.target.value) })}
        >
          <option value="">All dogs</option>
          {keyedDogs(dogs.data?.dogs).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
          <option value={STATS_DOG_KEYS.unknown}>Unknown dog</option>
          <option value={STATS_DOG_KEYS.hidden}>Hidden (blind review)</option>
          <option value={STATS_DOG_KEYS.other}>Other animals</option>
        </select>
      </label>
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
      <span className={styles["muted"]}>Up to {STATS_PLACES_MAX_DAYS} days</span>
    </>
  );

  return (
    <div className={styles["tab"]}>
      <div className={local["filtersBar"]}>
        <p className={styles["muted"]}>
          {camera !== undefined ? `${cameraName(camera)} · ` : ""}
          {from === to ? from : `${from} to ${to}`}
        </p>
        <Button icon="filter" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
          Filters
        </Button>
      </div>
      <div className={local["filtersInline"]}>
        <div className={styles["toolbar"]}>{controls}</div>
      </div>
      <Sheet
        open={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        title="Filters"
        placement="bottom"
        footer={
          <Button variant="primary" block onClick={() => setFiltersOpen(false)}>
            Done
          </Button>
        }
      >
        <div className={local["sheetFields"]}>{controls}</div>
      </Sheet>

      <section className={styles["panel"]} aria-label="Heat map">
        <header className={styles["panelHeader"]}>
          <h2>Where the time was spent</h2>
          {heat.data && (
            <span className={styles["muted"]}>
              {heat.data.days} day{heat.data.days === 1 ? "" : "s"} with data
            </span>
          )}
        </header>
        {heatKey.note && <p className={styles["muted"]}>{heatKey.note}</p>}
        {camera === undefined && !cameras.isPending && (
          <p className={styles["muted"]}>No camera to show.</p>
        )}
        {heat.isError && (
          <p className={styles["error"]} role="alert">
            {errorMessage(heat.error)}
          </p>
        )}
        {heat.isPending && camera !== undefined && <p className={styles["muted"]}>Loading…</p>}
        {heat.data && heatChart && snapshotUrl && camera !== undefined && (
          <div className={local["heatStage"]}>
            <img
              className={local["heatImage"]}
              src={snapshotUrl}
              alt={`Still of ${cameraName(camera)} at this preset`}
              hidden={!overImage}
              onError={() => setFailedUrl(snapshotUrl)}
              onLoad={() => setFailedUrl(null)}
            />
            <div className={local["heatLayer"]}>
              <EChart
                option={heatChart}
                height="100%"
                ariaLabel={`Time per spot on ${cameraName(camera)} from ${from} to ${to}`}
                onPointClick={onHeatClick}
              />
            </div>
            {heatNotice(heat.data) && (
              <div className={styles["overlay"]}>{heatNotice(heat.data)}</div>
            )}
          </div>
        )}
        <p className={styles["muted"]}>
          Brighter cells held a {dogKey === STATS_DOG_KEYS.other ? "animal" : "dog"} longer.{" "}
          {overImage ? "" : "No still is stored for this preset, so the grid is drawn plain. "}
          Click a cell to open the camera's events of the range.
        </p>
      </section>

      <div className={local["grid2"]}>
        <section className={styles["panel"]} aria-label="Zones">
          <header className={styles["panelHeader"]}>
            <h2>Zones</h2>
          </header>
          {zones.isError && (
            <p className={styles["error"]} role="alert">
              {errorMessage(zones.error)}
            </p>
          )}
          {zones.data && zoneList.length === 0 && (
            <p className={styles["muted"]}>No zone visits in this range.</p>
          )}
          {zoneList.length > 0 && (
            <table className={local["table"]} aria-label="Time per zone">
              <thead>
                <tr>
                  <th>Zone</th>
                  {search.camera === undefined && <th>Camera</th>}
                  <th className={local["num"]}>Time</th>
                  <th className={local["num"]}>Visits</th>
                  <th className={local["num"]}>Mean stay</th>
                </tr>
              </thead>
              <tbody>
                {zoneList.map((z) => (
                  <tr key={z.zoneId} className={z.deleted ? local["deleted"] : undefined}>
                    <td data-label="Zone">
                      <StatsLinkTo link={z.link}>{z.label}</StatsLinkTo>
                    </td>
                    {search.camera === undefined && (
                      <td data-label="Camera">{cameraName(z.cameraId)}</td>
                    )}
                    <td data-label="Time" className={local["num"]}>
                      {formatDuration(z.dwellMs)}
                    </td>
                    <td data-label="Visits" className={local["num"]}>
                      {z.visits}
                    </td>
                    <td data-label="Mean stay" className={local["num"]}>
                      {formatDuration(z.meanDwellMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className={styles["panel"]} aria-label="Moves between zones">
          <header className={styles["panelHeader"]}>
            <h2>Moves between zones</h2>
          </header>
          {matrix && matrixChart ? (
            <EChart
              option={matrixChart}
              height={transitionsHeight(matrix.labels.length)}
              ariaLabel={`Moves between zones from ${from} to ${to}`}
              onPointClick={onMoveClick}
            />
          ) : (
            zones.data && <p className={styles["muted"]}>No moves between zones in this range.</p>
          )}
        </section>
      </div>

      <section className={styles["panel"]} aria-label="Together">
        <header className={styles["panelHeader"]}>
          <h2>Together</h2>
          {visionGrade && household.data && household.data.length > 0 ? (
            <span
              className={`${styles["chip"]} ${styles[`quality-${visionGrade}`]}`}
              title="Mean analysed share of the range's days"
            >
              {QUALITY_LABELS[visionGrade]}
            </span>
          ) : null}
        </header>
        {household.isError && (
          <p className={styles["error"]} role="alert">
            {errorMessage(household.error)}
          </p>
        )}
        <dl className={styles["rows"]}>
          <div className={styles["row"]}>
            <dt title="At least two of your dogs visible at once, on any cameras">Dogs together</dt>
            <dd>{formatDuration(totals.togetherMs)}</dd>
          </div>
          <div className={styles["row"]}>
            <dt title="A dog and a person on the same camera">Dog with a person</dt>
            <dd>{formatDuration(totals.dogPersonMs)}</dd>
          </div>
          <div className={styles["row"]}>
            <dt>People seen</dt>
            <dd>{formatDuration(totals.personMs)}</dd>
          </div>
        </dl>
        <div className={styles["chartBox"]}>
          <EChart
            option={togetherChart}
            height={heatHeight}
            ariaLabel={`Dogs together and with people per day from ${from} to ${to}`}
            onPointClick={onTogetherClick}
          />
          {visionNotice && <div className={styles["overlay"]}>{visionNotice}</div>}
        </div>
        {overview.data && (
          <>
            <h3 className={styles["muted"]}>
              Pairs on {overview.data.day}: {formatDuration(overview.data.household.togetherMs)}{" "}
              together{" "}
              <FlagChip flags={overview.data.household.flags.togetherMs} format={formatDuration} />{" "}
              <QualityChip quality={overview.data.quality} />
            </h3>
            {pairs.length === 0 ? (
              <p className={styles["muted"]}>No two dogs were seen together that day.</p>
            ) : (
              <ul className={local["list"]}>
                {pairs.map((p) => (
                  <li key={p.key} className={local["listRow"]}>
                    <StatsLinkTo link={p.link}>{p.label}</StatsLinkTo>
                    <span>{formatDuration(p.ms)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
    </div>
  );
}
