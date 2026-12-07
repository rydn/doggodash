# Mobile-first UI overhaul (design)

Swarm run 20261207-c82778, task #184. Scope: `apps/web` only. **No server or contract change is
required**; two optional API additions are listed in section 9 and are out of scope for this run.

Grounding (read before changing anything):

- `apps/web/src/api/events.ts` already holds ONE `EventSource` on `GET /api/events` for the whole
  app (opened by `Shell`). Every `track.*`, `bark.*`, `notification.created`, `stats.updated`
  event invalidates the matching query keys, and a reconnect (`onopen`) invalidates everything.
  The live feed is built on this: no new transport.
- CSP (`apps/server/src/http/server.ts` `CONTENT_SECURITY_POLICY`): `default-src 'self'`,
  `style-src 'self'` (no `'unsafe-inline'`), `img-src 'self' blob: data:`,
  `media-src 'self' blob:`, `connect-src 'self'`, `font-src 'self'`. Consequences:
  - System fonts only, no Google Fonts, no CDN, no remote images.
  - Styles live in CSS modules / `global.css`. React `style={{...}}` is fine (it is applied via
    CSSOM, which CSP allows; existing code already does it for colour swatches and the PTZ
    joystick). Never `setAttribute("style", ...)`, never `innerHTML` with `style=` attributes, never
    a `<style>` element. ECharts stays behind `cspSafeOption` (`components/charts/tooltip.ts`).
  - Icons are inline SVG React components (`components/ui/icons.tsx`) or SVG files under
    `apps/web/public/` (same origin).
  - A web app manifest falls under `default-src 'self'`: allowed when served from the app.
- Privacy (public repo): no dog names (tests use "Dog A" / "Dog B"), no IPs, MACs, camera
  credentials, serials or firmware strings in code, tests, fixtures or docs. Dog names and colours
  come only from `GET /api/dogs` at runtime.
- Bundle rule (memory `web/stats-page-frame`): `/stats` is lazy; nothing that `router.tsx` imports
  eagerly may import `components/charts/*`, `echarts`, `uplot` or
  `pages/stats/overview-math.ts` (it imports chart tooltip helpers). Home and Barks use the tiny
  inline-SVG `MiniBars` (section 1) instead of ECharts.
- jsdom (tests) lacks `IntersectionObserver`, `matchMedia`, `HTMLDialogElement.showModal` and
  media playback. Every primitive must feature-detect and degrade (treat tiles as visible, sheet
  as a non-modal `open` dialog, no autoplay).

---

## 1. Design system

### 1.1 Tokens (`apps/web/src/styles/global.css`)

Keep the existing token names (`--bg`, `--surface-1/2`, `--border`, `--text`, `--text-muted`,
`--accent`, `--accent-text`, `--ok`, `--warn`, `--danger`, `--radius`, `--gap`, `--font`, `--mono`)
so no existing CSS module breaks; add:

| Group | Tokens |
| --- | --- |
| Spacing (4 px scale) | `--space-1:4px --space-2:8px --space-3:12px --space-4:16px --space-5:24px --space-6:32px --space-7:48px` (`--gap` stays 16px, becomes `var(--space-4)`; on phones `--gap: 12px`) |
| Radii | `--radius-sm:6px --radius:10px --radius-lg:16px --radius-pill:999px` (`--radius` grows 8 -> 10) |
| Type scale | `--text-xs:12px --text-sm:13px --text-md:15px --text-lg:17px --text-xl:20px --text-2xl:26px --text-3xl:32px`; `--weight-medium:500 --weight-bold:650`; numbers use `font-variant-numeric: tabular-nums` (`.num` utility) |
| Elevation | `--shadow-1` (cards), `--shadow-2` (sheets, tab bar), `--shadow-3` (toasts); dark mode uses lighter border + subtle shadow |
| Colour roles | `--surface-3` (pressed), `--surface-overlay` (scrim, rgba), `--accent-soft` (accent at ~15 % for chips/selected), `--ok-soft --warn-soft --danger-soft`, `--focus` (focus ring colour), `--live` (red dot for "live now") ; light and dark values both defined |
| Interaction | `--tap:44px` (min touch target), `--tap-lg:56px` (queue action buttons), `--focus-ring: 0 0 0 3px var(--focus)`; `--ease: cubic-bezier(.2,.8,.2,1)`, `--dur-fast:120ms --dur:200ms` |
| Safe areas | `--safe-top: env(safe-area-inset-top, 0px)` and `-right/-bottom/-left`; `--tabbar-h: 56px`; `--appbar-h: 52px` |
| Layout | `--content-max: 1280px` |

Base rules: `html { -webkit-text-size-adjust: 100%; }`, `body { overscroll-behavior-y: none; }`,
`button, a, [role=button] { min-height: var(--tap); touch-action: manipulation; }` (scoped so
inline `button.link` keeps 0 padding but gets a 44 px hit area via padding block),
`-webkit-tap-highlight-color: transparent`, `:focus-visible { outline: none; box-shadow:
var(--focus-ring); }`, inputs and selects 16 px font on phones (prevents iOS zoom),
`@media (prefers-reduced-motion: reduce)` zeroes `--dur*`. Keep dark default and
`prefers-color-scheme: light` override (no manual theme switch this run).

Breakpoints (literal, CSS cannot use custom properties in media queries):

- phone: `< 640px` (default styles are written for phones; mobile first)
- tablet: `@media (min-width: 640px)`
- desktop: `@media (min-width: 1024px)` (side navigation appears)
- wide: `@media (min-width: 1440px)`

### 1.2 Primitives (`apps/web/src/components/ui/`)

All are small, dependency-free, styled by `ui.module.css` (one module for all primitives keeps the
task self-contained). Exported from `components/ui/index.ts`.

| File | Component / export | Notes |
| --- | --- | --- |
| `icons.tsx` | `Icon` set: home, video, list, paw, wave (barks), more, chevron-left/right, play, pause, volume, volume-off, fullscreen, close, undo, skip, check, x, filter, camera, person, bird, cat, bell, clock, settings, storage, health, stats, tag | 24 px viewBox, `currentColor`, `aria-hidden` by default; hand-written paths (no icon font) |
| `Button.tsx` | `Button` (variants primary, secondary, ghost, danger; sizes md 44 px, lg 56 px; `block`), `IconButton` (square 44 px, required `label` -> `aria-label`, optional `pressed` -> `aria-pressed`) | plain `<button type="button">` |
| `Card.tsx` | `Card` (`as` section/article/li, `interactive` variant with pressed state), `CardHeader` | |
| `Chip.tsx` | `Chip` (static, optional colour dot via style background), `FilterChips` (single or multi select `role="group"` of `aria-pressed` toggles, horizontally scrollable row on phones) | |
| `SegmentedControl.tsx` | `SegmentedControl<T>` (`role="radiogroup"`, arrow keys) | Replaces ad-hoc tab rows (events Tracks/Barks, stats tabs, queue modes) |
| `Sheet.tsx` | `Sheet` (bottom sheet on phones, right-side drawer on >= 1024 px; native `<dialog>` + `showModal()` when available, else `open` attribute; Esc and scrim close; drag handle; `aria-labelledby`) | EventDrawer/BarkDrawer render inside it on phones |
| `EmptyState.tsx` | `EmptyState` (icon, title, body, optional action) | |
| `Skeleton.tsx` | `Skeleton` (line, block, tile with `aspect-ratio`), shimmer disabled for reduced motion | |
| `MiniBars.tsx` | `MiniBars` (inline SVG bar strip: `values: number[]`, `labels`, `highlight` index, `color`, accessible `<title>` + visually-hidden table) | No ECharts; used by Home and Barks |
| `RelativeTime.tsx` + `time.ts` | `useNow(intervalMs=30_000)` (one shared ticking store via `useSyncExternalStore`, paused while `document.hidden`), `relativeTime(ms, nowMs)` pure ("now", "2 min ago", "1 h ago", "yesterday 14:05"), `RelativeTime` renders `<time dateTime>` | `time.ts` is pure and unit-tested |
| `Toast.tsx` | `ToastHost` + `useToast()` (undo toasts for the queues; `role="status"`) | rendered once by Shell |

### 1.3 PWA-ish shell metadata (`apps/web/index.html`, `apps/web/public/`)

- `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`
- `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f1115">` and a light one
- `<meta name="apple-mobile-web-app-capable" content="yes">`, `mobile-web-app-capable`,
  `apple-mobile-web-app-status-bar-style=black-translucent`, `apple-mobile-web-app-title=DoggoDash`
- `<link rel="manifest" href="/manifest.webmanifest">` (`display: standalone`, `start_url: "/"`,
  colours, one SVG icon + a 180 px PNG apple-touch-icon generated from the SVG; plain paw glyph,
  no third-party artwork). **No service worker.**
- Check the server's static handler serves `.webmanifest` (content type
  `application/manifest+json`) and that non-/api paths stay public (they are: `isPublicRequest`).

---

## 2. App shell (`components/Shell.tsx`, `components/nav/*`)

- **Phones (< 1024 px):** top app bar (brand left, page title from route, right: "barking now"
  pulse when `analytics.status` has an open episode, and the **More** icon button). Bottom tab bar
  fixed with `padding-bottom: var(--safe-bottom)`: **Home** `/`, **Live** `/live`, **Events**
  `/events`, **Dogs** `/dogs`, **Barks** `/barks`. Dogs and Barks tabs carry a count badge of work
  waiting (section 4/5 queue sizes, capped "20+", from the first queue page; hidden when 0).
  `main` gets `padding-bottom: calc(var(--tabbar-h) + var(--safe-bottom) + var(--space-4))`.
- **More** opens a `Sheet` with: Stats, Storage, Health, Settings, Label crops (detailed),
  Review & evaluate, Label an hour of audio (detailed), signed-in user, Log out.
- **Desktop (>= 1024 px):** left rail (240 px, collapsible to 72 px icons at 1024-1279) with all
  destinations grouped: Overview (Home, Live, Events, Stats), Dogs (Tag dogs, Dogs, Label crops,
  Review), Barks (Barks, Review barks, Label an hour), System (Storage, Health, Settings). No
  bottom bar.
- `nav-items.ts`: one pure list of destinations `{to, label, icon, group, tab?: boolean}` used by
  both navs (testable).
- Keep the single `useServerEvents` call and the logout mutation in Shell; mount `ToastHost`.
- Hide the tab bar on full-bleed pages? No: keep it everywhere for predictability, except the
  camera page in landscape fullscreen (handled by the browser fullscreen API).

Routes (`router.tsx`, one owner task):

| Path | Component | Change |
| --- | --- | --- |
| `/` | `pages/home` `HomePage` | NEW (was LivePage) |
| `/live` | `pages/live` `LivePage` | moved from `/`; not-found link text "Back to home" |
| `/dogs` | `pages/dogs` | becomes the Dogs hub |
| `/dogs/tag` | `pages/tag` `TagQueuePage` | NEW: quick track tagging (search `?mode=unknown|guesses`) |
| `/barks` | `pages/barks` `BarksPage` | NEW: barks hub + analysis |
| `/barks/review` | `pages/barks` `BarkQueuePage` | NEW: quick bark review |
| all others | unchanged paths | |

---

## 3. Home dashboard (`/`, `apps/web/src/pages/home/`)

Layout, phone (single column, in this order); tablet two columns (cameras + today left, feed
right); desktop: cameras row on top full width, below a 2:1 grid (feed | today + quick actions).

1. **"Now" strip:** greeting by time of day, "Barking now" chip (open episode from
   `analytics.status`), cameras online `n/m` (from `camerasQuery`), last event relative time.
2. **Cameras:** horizontal scroll-snap row of `LiveTile`s on phones (one tile ~85 % width), grid on
   tablet+. Each tile: sub stream (poster first), camera name, status badge, **unmute toggle**,
   tap video -> `/camera/$cameraId`. Only tiles that are on screen stream
   (`IntersectionObserver`, rootMargin 100 px; off-screen tiles show the poster); page hidden
   stops all (already done by the player).
3. **Today at a glance** (`statsQueries` overview for today via `GET /api/stats/overview`):
   one compact card per dog (colour dot + name from `/api/dogs`, active time, rest time, bark
   episodes) plus household cards: bark episodes / bark count / longest bout, people time,
   other animals time, and a data-quality chip with "updated <relative builtMs>". A `MiniBars`
   "today by hour" strip from `GET /api/stats/days?from=today&to=today` `hourly.activeMs`
   (household row) with bark episodes per hour as a second row. Each card links to
   `/stats` (overview tab) or `/events` with the same filters `pages/stats/links.ts` builds
   (`links.ts` and `stats-time.ts` are safe to import; `overview-math.ts` is NOT).
4. **Live activity feed** (main feature, see 3.1).
5. **Quick actions:** "Tag N dog tracks" -> `/dogs/tag`, "Review N barks" -> `/barks/review`,
   "Open timeline" (camera picker sheet) -> `/timeline/$cameraId`.

### 3.1 Live feed

Transport: **existing SSE** (`/api/events`) + React Query. No new endpoint. Sources:

| Source | Query | Invalidated by (already in `api/events.ts`) |
| --- | --- | --- |
| Tracks | `GET /api/analytics/tracks?from=now-24h&limit=30` (all classes) | `track.started/updated/ended/thumbnail/identity` -> `analytics.tracks()` |
| Bark episodes | `GET /api/audio/episodes?from=now-24h&limit=30` | `bark.started/ended/updated` -> `audio.episodes()` |
| Alerts | `GET /api/notifications?limit=10` | `notification.created` -> `system.notifications()` |

Query keys must sit under those prefixes (`queryKeys.analytics.trackList(q)`,
`queryKeys.audio.episodeList(q)`, `queryKeys.system.notifications()`), so invalidation works with
zero changes to `events.ts`. `from` is rounded down to the minute so the key is stable.
Polling fallback: `refetchInterval: 60_000` on the three feed queries only when SSE is
unavailable or erroring. To know that, `useServerEvents` exposes connection state through a tiny
external store (`api/events.ts`: `sseStatus` = connecting | open | closed, set in
`onopen`/`onerror`); the home page and the app bar read it (a grey "offline, refreshing every
minute" chip). This is the only change to `events.ts` and does not touch `applyServerEvent`.

`pages/home/feed-math.ts` (pure, unit-tested):

```ts
type FeedItem =
  | { kind: "track"; key: `t${number}`; atMs: number; live: boolean; track: TrackSummary }
  | { kind: "bark"; key: `b${number}`; atMs: number; live: boolean; episode: BarkEpisodeSummary }
  | { kind: "alert"; key: `n${number}`; atMs: number; notification: Notification };
export type FeedFilter = "all" | "dogs" | "people" | "animals" | "barks" | "alerts";
buildFeed(tracks, episodes, notifications, filter): FeedItem[]   // newest first, by startMs/tsMs
groupByTime(items, nowMs): { label: "Now" | "Last hour" | "Earlier today" | "Yesterday"; items }[]
newKeys(prevKeys, items): Set<string>  // keys that appeared since the last render -> "new" pulse
```

Rules: drop bark episodes with `duplicateOfId` (the louder camera's episode is shown); `live`
when `endMs === null`; dogs = class dog (cat goes to animals), animals = cat + bird; alerts sorted by
`tsMs`. A track with identity shows the dog chip (colour + name), "Unknown dog" or "Not ours";
blind/held-out tracks never show a guess (reuse `IdentityBlock`'s blind rule; the summary
identity of a held-out track without a correction must render as no chip).

Feed row (`FeedRow.tsx`): 64 px thumbnail (track `thumbnailUrl`; bark rows a kind-coloured wave
icon; alerts a bell), title ("Dog A on Garden" style: identity or class + camera name), meta line
(duration or "live" pulsing red dot, bark count, relative time via `RelativeTime`). Whole row is
one link: track -> `/events?track=<id>` (drawer opens), bark -> `/events?tab=barks&episode=<id>`,
alert with camera -> `/timeline/$cameraId?t=<tsMs>` else `/health`. New rows animate in
(`--dur`, none with reduced motion) and get a 3 s accent edge. `FilterChips` above the list; the
filter is kept in `?feed=` on `/` (validateSearch in router). Footer: "See all events" ->
`/events`. Empty state per filter. Skeleton rows while loading.

---

## 4. Dog tagging

### 4.1 Quick queue `/dogs/tag` (`apps/web/src/pages/tag/`)

The fastest useful action is a **track correction**: one decision tags a whole track, sets its
effective identity immediately, and correction vectors join the gallery (server
`identity/gallery.ts`). So the queue is per track, not per crop. Existing endpoints only:

- Queue source `GET /api/analytics/tracks?class=dog&identity=unknown&limit=20` (mode
  "unknown", default), or `identity=dog` with `identity.corrected === false` filtered on the client
  (mode "guesses": confirm the matcher's guess). Next page via `nextCursor` when the local queue
  drops under 5. Exclude open tracks (`endMs === null`).
- Card detail `GET /api/identity/tracks/:trackId` (embeddings with `hasImage` -> up to 6 crop
  thumbs via `GET /api/identity/crops/:embeddingId/image`; `auto.dogId/confidence` for the guess;
  this endpoint is blind for held-out tracks, so a held-out track shows no guess and is skipped in
  "guesses" mode).
- Write `PUT /api/identity/tracks/:trackId/correction` `{kind:"dog", dogId}` | `{kind:"not_ours"}`
  | `{kind:"not_a_dog"}` | `{kind:"mixed"}`.
- Undo: previous correction from the detail (`correction` field) -> PUT it back, or
  `DELETE .../correction` when there was none.

Card UI (one card at a time, max-width 560 px, centred):

- Big media: track thumbnail (16:9) with a crop strip below (tap a crop to enlarge); camera
  name, relative time, duration; guess chip in "guesses" mode ("Looks like Dog A - 82 %").
- Sticky bottom action area (above the tab bar, `--tap-lg` buttons, thumb reach):
  one large button per active dog (`keyedDogs()` order from `api/dogs.ts`, dog colour as the
  left edge + name, digit hint 1-9 on keyboards), then a row: **Not ours**, **Not a dog**,
  **Mixed**, **Skip**. In "guesses" mode the guessed dog's button is first and highlighted.
- Header: segmented control Unknown | Check guesses, progress "12 tagged this session · 37 left"
  (left = loaded + "more" when `nextCursor`), **Undo** icon button (also in a 5 s toast after each
  action).
- "Clip" link: `/events?track=<id>` opens the event drawer (play from recordings).
- Optional swipe (pointer events on the card): left = Skip, right = accept the highlighted guess
  (only when a guess is visible). Buttons remain the primary path; swipe off with reduced motion.
- Keyboard: 1-9 dog, N not ours, X not a dog, M mixed, S or ArrowRight skip, Z or Backspace undo
  (reuse `isTyping` guard pattern from identity-label).
- Optimistic: advance immediately, mutation in background; on failure restore the card at the
  front and toast the error (`labelErrorMessage`-style mapping).
- Empty state: "All caught up" with links to Label crops (detailed) and Review.

`pages/tag/tag-queue.ts` (pure, unit-tested): `queueReducer` (load page, act, skip, undo, failure
restore), `undoEntryFor(detail)`, `correctionFor(action)`, `progress(state)`.

### 4.2 Existing pages made mobile

- `/identity/label` (crop labeller): keep its keyboard workflow; on phones switch the grid to 2
  columns, make tiles tap-to-select with a sticky bottom action bar (dog buttons from
  `keyedDogs`, Not ours, Unsure, Bad crop, posture as a `SegmentedControl` in a "More" sheet),
  move filters into a `Sheet` behind a filter icon, help overlay only on >= 1024 px.
- `/identity/review`: ReviewList table -> cards on phones (crop strip, truth chips as buttons);
  EvaluationPanel tables scroll horizontally inside a card (`overflow-x: auto`) on phones.
- `/dogs` hub: top call-to-action card "Tag N dogs" -> `/dogs/tag` (count from the same queue
  query as the tab badge), per-dog cards (colour, name, crop counts, edit/archive in a `Sheet`
  instead of inline table rows), links to Label crops and Review. The dogs table becomes cards
  under 640 px.

---

## 5. Barks

### 5.1 Quick review queue `/barks/review` (`apps/web/src/pages/barks/`)

Existing endpoints only:

- Queue `GET /api/audio/episodes?review=unreviewed&limit=20` (newest first), drop open episodes
  (`endMs === null`) and duplicates (`duplicateOfId !== null`); page with `nextCursor`.
- Detail `GET /api/audio/episodes/:episodeId` (label, candidates, peaks).
- Write `POST /api/audio/labels` `{cameraId, episodeId, startMs, endMs, label}` (upserts the
  episode's label and sets its review: same kind confirms, other kind / other_dog corrects,
  not_dog rejects, unsure leaves unreviewed; `reviewForLabel` in shared). Reuse
  `pages/audio-label/label-math.ts` `episodeLabelBody` for the body.
- Undo: previous label from the detail -> `PATCH /api/audio/labels/:id` back, or
  `DELETE /api/audio/labels/:id` when there was none.
- Invalidation via existing `invalidateAfterLabelling` (`pages/audio-label/queries.ts`).

Card UI:

- Kind chip (colour from `pages/audio-label/labels.ts`), camera, relative time, duration, bark
  count, confidence.
- Player: `PlaybackPlayer` over the clip window (`clipStartMs ?? startMs - BARK_PLAY_PREROLL_MS`
  to `clipEndMs ?? endMs + 2 s`) with the new controls (section 6), big round Play button, and a
  `WaveformStrip` of the same window (`GET /api/audio/cameras/:cameraId/waveform`, markers null,
  labels and spans empty) showing the episode block and playhead; tap the waveform to seek.
  First play needs a tap (autoplay with sound is refused on phones); after that the next card
  autoplays if the browser allows, else shows the Play button.
- Big buttons (`--tap-lg`): **Yes, <kind>** (primary), the other three kinds, **Not a dog**,
  **Other dog**, **Unsure**, then **Skip**, **Undo**.
- "Which dog": read-only in this run. When the episode has `trackId`, show that track's identity
  chip and a "Change dog" link to `/dogs/tag`-style correction sheet for that track (same PUT
  correction as 4.1, reusing `pages/tag` components); when it only has candidates, list them
  ("Seen: Dog A on Garden, 70 % overlap"). Changing attribution of an unattributed episode needs
  API A2 (section 9).
- Keyboard: Space play/pause, 1 yes, 2-4 other kinds, N not a dog, O other dog, U unsure,
  S skip, Z undo.

`pages/barks/bark-queue.ts` (pure): reducer like `tag-queue.ts`, `clipWindow(episode)`,
`labelFor(episode, choice)`, `undoFor(detail)`.

### 5.2 Barks hub `/barks` (analysis, no ECharts)

- Today card: episodes, barks, total bark time, longest bout (link to timeline at the bout via
  `pages/stats/links.ts` `boutLink`), "Review N" CTA.
- Last 7 days: `GET /api/stats/days?from=-6d&to=today` household row -> `MiniBars` of
  `barkEpisodes` per day (tap a bar -> `/events?tab=barks&from=day&to=day`).
- Busiest hours: sum `hourly.barkEpisodes` over the 7 days -> 24-bar `MiniBars`, top 3 hours as
  text ("Most barking 07:00-08:00").
- Per dog (today and 7 days): overview `dogs[].day.barkEpisodes/barkMs` with dog colours; the
  Unknown/Hidden grey rows as in the stats page rules (memory `web/stats-page-frame`).
- Kinds split (bar/howl/whine/growl ms) as a stacked single bar.
- Recent episodes list (reuse feed row style) -> BarkDrawer.
- Links: "Full analysis" -> `/stats?tab=barks`, "Label an hour (detailed)" -> `/audio/label`.

### 5.3 Existing bark pages

`/audio/label`: CSS-only mobile pass (controls wrap, waveform full width, panels stack, key
help hidden under 1024 px, label buttons 44 px). `/events?tab=barks` BarkList/BarkDrawer: see 7.

---

## 6. Audio controls

### 6.1 Live tiles (`components/live/`)

- New `LiveTile.tsx` (shared by `/live` and Home): header (name, `StatusBadge`), the player, an
  overlay bottom bar with **IconButton volume / volume-off** (`aria-pressed`, label
  "Unmute <camera>" / "Mute <camera>") and an expand button. The unmute button sits OUTSIDE the
  `<Link>` (today the whole player is wrapped in a Link; clicks on the button must not navigate):
  the video area is the link, the control bar is a sibling layer.
- `audio-focus.ts`: tiny external store (`useAudioFocus(cameraId)`), at most ONE unmuted live
  tile in the app; unmuting one mutes the others. Reset on route change away from the page
  (component unmount clears focus if it owns it).
- `LivePlayer` already handles `muted` changes (sets `video.muted`, calls `play()`). Add:
  `onAudioAvailable?(has: boolean)` from the video's audio tracks (`video.audioTracks?.length`
  or `mozHasAudio`/`webkitAudioDecodedByteCount` where available; unknown -> true), so the button
  is disabled with title "No audio from this camera" when known silent; and a `visible` prop
  (from IntersectionObserver in LiveTile) that destroys the stream when false (poster only).
- If `play()` rejects after unmuting (policy), set muted back and toast "Tap again to play sound".
- `CameraPage` keeps its own mute button, restyled as IconButton (section 7).

### 6.2 Timeline / clip player (`pages/timeline/`)

Today `PlaybackPlayer` renders `<video muted={false}>` with no controls, and `#play()` stays
paused when unmuted autoplay is refused (typical on phones), so nothing plays until the user finds
the toolbar Play button. Design:

- New `PlayerControls.tsx` overlay on the video (auto-hides after 3 s while playing; always
  visible while paused or on focus): Play/Pause (large centre button on phones), back 10 s,
  forward 10 s, current wall clock (`formatClock`), **Mute toggle + volume slider**
  (`<input type="range">`, hidden on phones where volume is a hardware control; mute stays),
  speed menu (moves from the toolbar on phones), fullscreen (`requestFullscreen` /
  `webkitEnterFullscreen` on iOS video).
- `PlaybackPlayer` new optional props `muted`, `volume`, `onMutedChange`, `controls?: boolean`
  (default false keeps BarkDrawer and tests unchanged until they opt in). Volume + muted persist
  in `localStorage` key `dd.playback.audio` (try/catch).
- `playback-source.ts` `#play()`: when `play()` rejects with `NotAllowedError` and the video is
  unmuted, retry muted once and report a new status `{ kind: "playing", mutedByPolicy: true }`
  (or a separate listener call), so the controls show a pulsing "Tap for sound" button. Keep the
  existing "stay paused" behaviour for any other rejection.
- Timeline page on phones: video full width at top (sticky while scrolling the scrubber is NOT
  required), toolbar collapses to: day picker (prev/next + date), Previous/Next event as icon
  buttons, Legend in a `Sheet` behind an info button, Export clip section collapsed into a
  `<details>`.

---

## 7. Responsive rules per existing page

General: content padded `max(var(--space-3), var(--safe-left/right))`; page header = title +
actions row that wraps; filters move into a `Sheet` behind a filter `IconButton` with an
active-count badge under 640 px, inline above 640 px; any `<table>` gets a card layout under
640 px (each row a `Card` with label/value pairs via `data-label` + CSS grid; a wrapper keeps
horizontal scroll for dense evaluation tables instead).

| Page | Phone (< 640) | Tablet / desktop |
| --- | --- | --- |
| Events `/events` | `SegmentedControl` Tracks/Barks; filters sheet; list rows as feed-style cards (thumb left); EventDrawer and BarkDrawer render in `Sheet` (full-height bottom sheet), close button 44 px; LoadMore stays | list + drawer side panel at >= 1024 (current behaviour) |
| Live `/live` | 1 column, tiles 16:9, control bar | auto-fit grid (current) |
| Camera `/camera/$id` | player full bleed, PTZ joystick below the player, talk + mute + fullscreen as a 44 px icon row; zone editor shows "Edit zones on a larger screen" note under 640 but stays usable | current two-column at >= 900 |
| Timeline | see 6.2 | current |
| Stats `/stats` | tabs as scrollable `SegmentedControl`; charts full width with height 220 px; range controls in a sheet; Places table -> cards | current |
| Storage | summary tiles 2-up; daily table -> cards | current |
| Health | camera status tables -> cards; AnalyticsCard/StatsCard stack; the inline `style={{display:flex...}}` in StatsCard moves into the CSS module | grid |
| Settings | single column form, sections as cards, sticky Save bar at bottom (above tab bar) | two-column label/field |
| Login / Setup | centred card, full width < 640, inputs 16 px | current |
| Audio label, Identity label/review, Dogs | see 4.2 and 5.3 | |

---

## 8. Coder task breakdown

Waves: T1 first; T2 and T3 after T1 (parallel); T4-T9 after T2 (+T3 where noted), parallel.
Parallel tasks never share a file. "NEW" = file created by that task.

**T1 Design system and PWA metadata** (deps: none)
- `apps/web/src/styles/global.css`
- `apps/web/index.html`
- NEW `apps/web/public/manifest.webmanifest`, `apps/web/public/icon.svg`, `apps/web/public/apple-touch-icon.png`
- NEW `apps/web/src/components/ui/{index.ts, ui.module.css, icons.tsx, Button.tsx, Card.tsx, Chip.tsx, SegmentedControl.tsx, Sheet.tsx, EmptyState.tsx, Skeleton.tsx, MiniBars.tsx, RelativeTime.tsx, time.ts, Toast.tsx}`
- NEW `apps/web/test/ui-primitives.test.tsx`, `apps/web/test/ui-time.test.ts`
- Verify: existing pages render unchanged (token names kept); server serves the manifest.

**T2 App shell, navigation and routes** (deps: T1)
- `apps/web/src/components/Shell.tsx`, `apps/web/src/components/Shell.module.css`
- NEW `apps/web/src/components/nav/{nav-items.ts, BottomTabs.tsx, SideNav.tsx, MoreSheet.tsx, Nav.module.css}`
- `apps/web/src/router.tsx` (all route changes of section 2, `?feed=` search for `/`)
- `apps/web/src/api/events.ts` (only the `sseStatus` store + hook, section 3.1)
- NEW stubs so routes compile: `apps/web/src/pages/home/index.tsx`, `apps/web/src/pages/tag/index.tsx`, `apps/web/src/pages/barks/index.tsx` (each exports the page component with a placeholder; T4/T5/T6 replace the body)
- Tests: `apps/web/test/dogs-page.test.tsx` (router test: add `/`, `/live`, `/dogs/tag`, `/barks`, `/barks/review`), NEW `apps/web/test/shell.test.tsx` (nav items, More sheet, sseStatus)

**T3 Live tiles and playback audio controls** (deps: T1)
- `apps/web/src/components/live/LivePlayer.tsx`, `LivePlayer.module.css`
- NEW `apps/web/src/components/live/{LiveTile.tsx, LiveTile.module.css, audio-focus.ts}`
- `apps/web/src/pages/live/LivePage.tsx`, `apps/web/src/pages/live/Live.module.css`
- `apps/web/src/pages/timeline/{PlaybackPlayer.tsx, playback-source.ts, index.tsx, Timeline.module.css}`, NEW `apps/web/src/pages/timeline/PlayerControls.tsx`
- Tests: `apps/web/test/pages.test.tsx` (LivePage: unmute button per tile, one unmuted at a time), `apps/web/test/timeline-events.test.tsx`, `apps/web/test/timeline-markers.test.ts` if it renders the page, NEW `apps/web/test/live-audio.test.tsx`, NEW `apps/web/test/playback-controls.test.tsx`; `barks-page.test.tsx` BarkDrawer must stay green untouched (new PlaybackPlayer props optional).

**T4 Home dashboard and live feed** (deps: T2, T3)
- `apps/web/src/pages/home/index.tsx` (replace stub), NEW `apps/web/src/pages/home/{Home.module.css, feed-math.ts, queries.ts, LiveFeed.tsx, FeedRow.tsx, TodayCards.tsx, CameraStrip.tsx, QuickActions.tsx}`
- Tests: NEW `apps/web/test/home-feed.test.ts` (feed-math), NEW `apps/web/test/home-page.test.tsx` (renders, SSE invalidation refetches feed, filter chips, links), NEW `apps/web/test/home-fixtures.ts` ("Dog A"/"Dog B" only)

**T5 Dog tagging quick queue and Dogs hub** (deps: T2)
- `apps/web/src/pages/tag/index.tsx` (replace stub), NEW `apps/web/src/pages/tag/{Tag.module.css, tag-queue.ts, queries.ts, TagCard.tsx, DogButtons.tsx, CorrectionSheet.tsx}`
- `apps/web/src/pages/dogs/{index.tsx, Dogs.module.css, dogs-math.ts}`
- Tests: NEW `apps/web/test/tag-queue.test.ts`, NEW `apps/web/test/tag-page.test.tsx`, `apps/web/test/dogs-page.test.tsx` (DogsPage describe only; T2 owns the router describe at the end of the file -> T5 runs after T2 or the coordinator serialises this one file)

**T6 Bark review queue and Barks hub** (deps: T2, T3; uses `pages/tag/CorrectionSheet.tsx` from T5 read-only, so T5 before T6 or drop the "Change dog" sheet to a link)
- `apps/web/src/pages/barks/index.tsx` (replace stub), NEW `apps/web/src/pages/barks/{Barks.module.css, BarksHub.tsx, BarkQueuePage.tsx, BarkCard.tsx, bark-queue.ts, queries.ts}`
- `apps/web/src/pages/audio-label/AudioLabel.module.css` (CSS-only mobile pass)
- Tests: NEW `apps/web/test/bark-queue.test.ts`, NEW `apps/web/test/barks-hub.test.tsx`; `label-page.test.tsx` must stay green

**T7 Identity labelling and review on phones** (deps: T2)
- `apps/web/src/pages/identity-label/{index.tsx, IdentityLabel.module.css}`
- `apps/web/src/pages/identity-review/{ReviewList.tsx, SpansPanel.tsx, EvaluationPanel.tsx, IdentityReview.module.css, index.tsx}`
- Tests: `apps/web/test/identity-label.test.tsx`, `apps/web/test/identity-review.test.tsx` (keyboard flows must keep working)

**T8 Events and camera pages responsive** (deps: T2, T3)
- `apps/web/src/pages/events/{index.tsx, Events.module.css, EventDrawer.tsx, list-parts.tsx, IdentityBlock.tsx}`, `apps/web/src/pages/events/barks/{BarkList.tsx, BarkDrawer.tsx}`
- `apps/web/src/pages/camera/{CameraPage.tsx, Camera.module.css}`, `apps/web/src/components/ptz/Ptz.module.css`, `apps/web/src/components/live/Talk.module.css`
- Tests: `apps/web/test/events-page.test.tsx`, `apps/web/test/events-identity.test.tsx`, `apps/web/test/barks-page.test.tsx` (EventsPage Barks tab, BarkDrawer, CameraPage describes), `apps/web/test/analytics-pages.test.tsx` if camera markup changes

**T9 Stats, storage, health, settings, auth responsive** (deps: T2)
- `apps/web/src/pages/stats/{index.tsx, Stats.module.css, BarksPlaces.module.css, Places.tsx}`, `apps/web/src/components/charts/Charts.module.css`
- `apps/web/src/pages/storage/{index.tsx, Storage.module.css}`
- `apps/web/src/pages/health/{index.tsx, AnalyticsCard.tsx, StatsCard.tsx, Health.module.css}`
- `apps/web/src/pages/settings/{index.tsx, Settings.module.css}`
- `apps/web/src/pages/auth/Auth.module.css`
- Tests: `apps/web/test/stats-overview.test.tsx`, `apps/web/test/admin-pages.test.tsx`, `apps/web/test/stats-admin.test.ts`, `barks-page.test.tsx` (HealthPage audio and SettingsPage bark describes; coordinate with T8 -> run T9 after T8 or assign that file's edits to T8 only)

**T10 (reviewer) integration pass**: `pnpm -F web typecheck test build`, bundle check (main
chunk has no echarts), CSP check in the built app (no CSP violations in the console on every
page, phone viewport 390x844 and desktop), privacy grep (no names/network details), keyboard and
screen-reader smoke test.

File overlap notes: `dogs-page.test.tsx` (T2 router describe vs T5 DogsPage describe) and
`barks-page.test.tsx` (T8 vs T9 describes) are the only shared files; serialise those pairs.

## 9. Optional API additions (not in this run)

- A1 `GET /api/analytics/tracks?corrected=false` so the "guesses" queue pages server side (today it
  filters on the client, which can return short pages).
- A2 `PUT /api/audio/episodes/:episodeId/attribution {trackId | null}` (choose among
  `candidates`), so "Which dog" works for unattributed barks.
- A3 queue counts (`GET /api/identity/queue-counts`, `GET /api/audio/episodes/count?review=`) for
  exact badges instead of "20+".

## 10. Risks

- Refetch load: every `track.*` event refetches the home feed's track list (30 rows) - fine for a
  household, but keep the feed limit small and `staleTime` default; do not add per-sample events.
- Autoplay policies differ (iOS Safari requires a gesture for sound; one gesture does not unlock
  later `play()` with sound on new elements). Design always offers a visible Play / "Tap for sound".
- Multiple live WebRTC streams on phones drain battery and bandwidth: only on-screen tiles stream.
- Blind review: no new view may show a prediction for a held-out track (tag queue uses the blind
  detail endpoint; feed hides chips for held-out tracks without correction).
- `<dialog>` support in jsdom is partial; Sheet must work with the `open` attribute fallback so
  tests can query its content.
