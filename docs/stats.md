# Statistics, dashboards and alerts

DoggoDash turns what the cameras saw and heard into daily statistics per dog: how long each dog
was visible, active and resting, where it spent its time, how much it barked, and whether a day
was unusual. This guide covers the Stats page, what each number means, how good the data behind
it is, the ntfy alerts, the defaults chosen for you, and how much disk the statistics use. How it
works inside is in the Phase 5 section of `docs/implementation_plan.md`.

Everything stays on the Mac: the statistics live in the database next to the tracks and bark
episodes they come from. Dog names come from the Dogs page at runtime and are never written to
the repository or to the log.

## How it works, in short

- The statistics are **rollups** built from the analytics tables (tracks, activity segments,
  bark episodes, coverage, stream health):
  - `rollup_minute`: per camera, minute and dog, the visible, active, resting and running time,
    the rough distance and the barking. Per camera and minute also the uptime, the analysed and
    listening time, people, other animals, a dog with a person and dogs together.
  - `rollup_day`: the same per local day, per camera and for the whole household (`*`, where a
    dog seen by both cameras at once counts once), with hourly arrays, zones, bark kinds, the
    longest rest and bout, and the data quality of the day.
  - `heat_grid`: where each dog stood, a 64 x 36 grid per camera, preset (camera pose), day,
    day/night and dog.
- The dashboards read only the rollups, so they stay fast with a year of data.
- A rollup is always **recomputed** from its sources, never added to. A correction (a track
  named, a dog changed, a held-out span edited) marks the minutes and days it touches, and the
  next build redoes them:
  - the **minute pass** every 30 s builds the minutes that changed and every minute that closed
    (a minute closes 2 minutes after it ended, so late detections are in);
  - **today** is rebuilt every 10 minutes;
  - the **heatmaps** of today every hour;
  - the **nightly run** at 02:50 (host time, before the 03:30 backup) rebuilds yesterday and
    every day marked since, then sends the day summary alert.
  - The page refreshes by itself when a build finishes (the `stats.updated` server event).
- Rollups are never deleted. When the raw rows behind a day are pruned by retention (samples
  after 30 days, health after 90 days, tracks and bark episodes after `trackRetentionDays`), a
  later rebuild keeps the stored numbers of that day instead of writing zeros, and the quality
  chip says "partly from an older build". The prune is also held back for a day that still
  waits for its rebuild.

## The Stats page

`/stats` has four tabs. Every chart point opens what is behind it: the events of that dog and
day, the bark episodes of that hour, the timeline at that minute or the camera's events in the
range. The footage may be gone (14 days of recordings by default); the target page says so.

- **Overview**: one card per dog for a day (default today) with visible, active and resting
  time, the rest-to-active ratio, the longest rest (gaps up to 60 s bridged), first and last
  activity, the distance in body lengths (rough: fast back-and-forth play under-reads) and the
  barking. Each number has an anomaly chip ("usual", "high", "low", or "not enough days yet")
  whose tooltip shows the 7- and 28-day median. Grey cards show **Unknown** (tracks not
  identified) and **Hidden** (blind review, below) when they are not zero. The household card
  shows dogs together, a dog with a person, people, other animals, barking and the longest
  bout. A 28-day sparkline per metric shows the trend against the median.
- **Activity**: visible, active and resting time over up to 31 days (step from 1 minute to 1
  hour depending on the range), the analysed share of camera time as a band, the usual active
  time for each hour as a dashed line, and active time by hour of day (polar chart).
- **Barks**: a calendar of barking per day (up to 366 days), barking by day and hour, the
  longest bouts, the kinds (bark, howl, whine, growl) and how much of the barking is attributed
  to each dog (the rest is "unattributed").
- **Places**: where the dogs spent their time per camera and preset, by day, night or both
  (over a still from recent footage at that preset when there is one, else a plain grid); time,
  visits and mean dwell per zone; moves between zones; and dogs together and with a person per
  day.

The Health page has a **Statistics** card: when the last nightly run finished and how long it
took, the days waiting for a rebuild, how far the minute pass lags, the last error, the time
zone and the alerts sent in 24 hours. **Rebuild statistics** rebuilds the last 30 days in the
background (also `POST /api/stats/rebuild` with up to 400 days).

## Data quality beside every number

Each statistic carries a quality chip. Its tooltip gives:

- **uptime**: the share of the day a camera stream was online;
- **analysed**: the share the vision analytics ran (vision statistics use this);
- **listening**: the share the audio was listened to (bark statistics use this);
- **identified**: the share of dog tracks named as one of your dogs (hidden tracks left out), and
  the counts of unknown and hidden tracks and of your corrections.

The grade is **good** at 95 % coverage or more, **partial** from 70 %, **poor** below. Today is
graded on the time so far. A chart whose data is poor says so instead of drawing a misleading
line. Statistics follow identity: if half the tracks are unknown, half of the visible time is in
the Unknown card, not split between the dogs. Labelling crops and correcting tracks
(`docs/identity.md`) moves that time to the right dog at the next build.

## Unusual days (baselines)

A number is compared with the same number on earlier days:

- the median and the median absolute deviation (MAD) of the previous 7 and 28 **valid** days (a
  day is valid when its coverage was at least 80 % and none of its numbers come from an older
  build);
- **high** when the modified z-score is at least 3.5, the value is at least twice the median and
  above an absolute floor (barking 60 s or 3 episodes, active 10 min, resting 30 min, visible 15
  min, together 10 min); **low** the same the other way, and only when the day's own coverage
  was good (a camera outage must not look like a lazy dog);
- the headline uses the 28-day result once there are 14 valid days, else the 7-day result once
  there are 5; before that it says "not enough days yet".

Flagged: each dog's active, resting and visible time and attributed barking; the household's
barking, bark episodes and time together.

## Alerts (ntfy)

Alerts use the existing notification outbox and ntfy (`notify.ntfy_url` and `notify.ntfy_topic`
in the server config; without them alerts are only listed under Notifications in Settings). Each kind
has a toggle in Settings and in the yaml (`notify.anomalies`, `notify.long_bark`,
`notify.unknown_animal`).

- **Long barking**: a bout (an episode and its continuations) of at least `longBarkMinS` (120 s),
  checked every 15 s while it lasts: "Barking for 3 min on <camera> (since 21:14) (Dog A)". One
  alert per bout.
- **Unknown animal**: a dog that is not yours or a cat (by default; unknown dogs and birds can be
  added) seen for at least `unknownAnimalMinS` (10 s) in the last 30 minutes. At most one per
  camera and kind in 30 minutes. Never for tracks re-identified later, never inside a held-out
  span.
- **Unusual barking tonight / today**: every 15 minutes, barking so far tonight (from the night
  start, once an hour old) or today (once 3 hours old) against the same hours on earlier days:
  "Barking 3.0x usual tonight". Once per day and window.
- **Day summary**: after the nightly run, one alert listing yesterday's flagged numbers (at most
  5 lines): "Yesterday: Dog A active 2.4x usual (1 h 50 min); Dog B rested 40% of usual."
- **Camera offline** is the existing health alert (`notify.camera_offline`).

At most `maxPerHour` (6) statistics alerts go out per toggle group and hour; more are stored as
"not sent: too many alerts in the last hour". Inside the quiet hours (none by default) alerts are
sent silently (priority 2), never dropped.

## Settings and the defaults chosen for you

The phase 5 design left ten questions to you (U1-U10). Each has a default that is in place now;
change it in Settings (or the server config where noted).

| | Question | Default | Where to change it |
|---|---|---|---|
| U1 | Time zone of the statistics days | the host's zone | `stats.timezone` in the server config (IANA name, e.g. `Europe/London`); rebuild the statistics afterwards |
| U2 | The night window (heatmaps, "tonight", the night filter) | 19:00-07:00, fixed hours | Settings, Statistics, night start and end |
| U3 | How long raw bark episodes and activity segments are kept | `trackRetentionDays` (365 days); the rollups keep the statistics forever | Settings, Analytics, track retention |
| U4 | How long `rollup_minute` is kept | forever (sizes below) | not configurable yet; thinning to 5 minutes after a year is possible later |
| U5 | Alert defaults | anomalies on, long bark on at 120 s, unknown animals on for not-yours dogs and cats, at most 6 per hour, no quiet hours | Settings, Notifications and Statistics |
| U6 | Dog names in alert texts | yes (your own ntfy over Tailscale); no link in the alert | not configurable |
| U7 | Heatmap background | a still from recent footage at the preset (cached 24 h, file mode 0600); a plain grid without footage | not configurable |
| U8 | Anomaly sensitivity | z >= 3.5, 2x the median, the absolute floors above; 28-day headline from 14 valid days, 7-day from 5 | Settings, Statistics (k, ratio, coverage, minimum days) |
| U9 | Activity at a pose that is not a saved preset | counted in every dog total; its heatmap is labelled "unsaved pose" | not configurable |
| U10 | Tracks of a held-out span | stay **Hidden** in the statistics even after the blind review is complete (corrected tracks count for their dog) | not configurable |

Hidden (U10) is the blind rule of `docs/identity.md`: a dog track that starts inside a held-out
span and has no correction is counted under Hidden, never under the dog the matcher guessed, so
the statistics cannot give the answers away during the blind review. Unknown-animal alerts are
not sent inside held-out spans either.

## Disk use

Measured with `apps/server/test/real/stats-measure.ts` on a synthetic day far busier than a real
one (two cameras; from 07:00 to 22:00 a 5-minute dog track every 10 minutes per camera, a person
every 30 minutes, a bark episode every 20 minutes); see `apps/server/test/real/results-phase5.md`.

| Table | Rows per day | Bytes per day (with indexes) | Per year |
|---|---|---|---|
| `rollup_minute` | 3,780 (2,880 camera rows, one per camera and minute, plus 900 dog rows) | about 340 KB | about 124 MB |
| `rollup_day` | 9 | about 8 KB | about 3 MB |
| `heat_grid` | 16 | about 3 KB | about 1 MB |

The camera rows are written for every minute whether or not a dog was seen, so even a quiet day
costs about 260 KB; the dog rows grow with the time the dogs are visible. A real day lands
between about 95 MB and 125 MB a year. The database uses incremental vacuum, so space freed by
retention is reused.

## When something looks wrong

- **A day shows zeros although the dogs were there**: check its quality chip. Poor coverage
  means the camera or the analytics were down. "Partly from an older build" means its raw rows
  were pruned and the numbers were kept from an earlier build.
- **Most of the time is Unknown**: identity needs labelled crops in that lighting
  (`docs/identity.md`); after labelling, the next builds move the time to the dogs.
- **Numbers did not follow a correction**: the minute pass picks it up within a minute for the
  last 7 days; older days are rebuilt at night. The Health card shows the days waiting.
- **After changing the time zone**: rebuild the statistics (Health page). Days already built keep
  the old zone's boundaries until rebuilt.
- **Too many alerts**: lower `maxPerHour`, raise `longBarkMinS` or the anomaly ratio, set quiet
  hours, or turn a kind off.

## For developers

- Server: `apps/server/src/stats/` (time, intervals, baselines, heat codec, sources, minute, day,
  heat, alerts, queries, routes, snapshot, index). Routes under `/api/stats` are in
  `packages/shared/src/api/stats.ts`.
- Web: `apps/web/src/pages/stats/` and the chart wrappers in `apps/web/src/components/charts/`
  (ECharts 6.1.0, Apache-2.0, tree-shaken; uPlot 1.6.32, MIT). The Stats route is lazy-loaded.
  The CSP stays strict (`style-src 'self'`): chart tooltips are built without inline style
  attributes.
- Tests: `apps/server/test/stats/` (unit, routes, the 35-day end-to-end test) and
  `apps/server/test/integration/stats.int.test.ts` (`RUN_INT=1`, the real `dd-daemon` on the
  synthetic two-dogs scene with bark audio and a fake ntfy).
