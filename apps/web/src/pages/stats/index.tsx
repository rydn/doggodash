// Statistics (/stats): four tabs kept in the URL (?tab=activity|barks|places; overview is the
// default), switched with a scrollable SegmentedControl so they fit a phone. This module and
// everything it imports (ECharts, uPlot) load lazily from router.tsx, so the live view's bundle
// does not grow.
import type { ReactNode } from "react";
import { SegmentedControl } from "../../components/ui/index.js";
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

const TAB_OPTIONS = STATS_TABS.map((t) => ({ value: t, label: STATS_TAB_LABELS[t] }));

export function StatsPage({ search, onSearchChange }: StatsTabProps) {
  const tab = statsTab(search);
  const Tab = TAB_COMPONENTS[tab];
  // The range tabs wait for the stats zone so their first requests use the right day bounds.
  const zone = useStatsTimeZone();
  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Statistics</h1>
        <SegmentedControl
          className={styles["tabs"]}
          label="Statistics view"
          options={TAB_OPTIONS}
          value={tab}
          onChange={(t) => onSearchChange(switchStatsTab(search, t))}
        />
      </header>
      <section aria-label={STATS_TAB_LABELS[tab]}>
        {zone === undefined && tab !== "overview" ? (
          <p className={styles["muted"]}>Loading…</p>
        ) : (
          <Tab
            search={search}
            onSearchChange={onSearchChange}
            timeZone={zone ?? browserTimeZone()}
          />
        )}
      </section>
    </div>
  );
}

export default StatsPage;
