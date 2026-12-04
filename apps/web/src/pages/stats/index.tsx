// Statistics (/stats): four tabs kept in the URL (?tab=activity|barks|places; overview is the
// default). This module and everything it imports (ECharts, uPlot) load lazily from router.tsx,
// so the live view's bundle does not grow.
import { type ReactNode, useId } from "react";
import { ActivityTab } from "./Activity.js";
import { BarksTab } from "./Barks.js";
import { OverviewTab } from "./Overview.js";
import { PlacesTab } from "./Places.js";
import styles from "./Stats.module.css";
import {
  STATS_TAB_LABELS,
  STATS_TABS,
  type StatsTab,
  type StatsTabProps,
  type StatsTabZoneProps,
  statsTab,
  switchStatsTab,
} from "./stats-search.js";
import { browserTimeZone } from "./stats-time.js";
import { useStatsTimeZone } from "./useStatsTimeZone.js";

const TAB_COMPONENTS: Readonly<Record<StatsTab, (props: StatsTabZoneProps) => ReactNode>> = {
  overview: OverviewTab,
  activity: ActivityTab,
  barks: BarksTab,
  places: PlacesTab,
};

export function StatsPage({ search, onSearchChange }: StatsTabProps) {
  const tab = statsTab(search);
  const tabsId = useId();
  const Tab = TAB_COMPONENTS[tab];
  // The range tabs wait for the stats zone so their first requests use the right day bounds.
  const zone = useStatsTimeZone();
  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Statistics</h1>
        <div className={styles["tabs"]} role="tablist" aria-label="Statistics">
          {STATS_TABS.map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              id={`${tabsId}-${t}`}
              aria-selected={tab === t}
              aria-controls={`${tabsId}-panel`}
              onClick={() => {
                if (t !== tab) onSearchChange(switchStatsTab(search, t));
              }}
            >
              {STATS_TAB_LABELS[t]}
            </button>
          ))}
        </div>
      </header>
      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
        {zone === undefined && tab !== "overview" ? (
          <p className={styles["muted"]}>Loading…</p>
        ) : (
          <Tab
            search={search}
            onSearchChange={onSearchChange}
            timeZone={zone ?? browserTimeZone()}
          />
        )}
      </div>
    </div>
  );
}

export default StatsPage;
