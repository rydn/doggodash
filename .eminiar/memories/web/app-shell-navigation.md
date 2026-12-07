---
name: web/app-shell-navigation
kind: decision
tags: []
related: [file:apps/web/src/components/Shell.tsx, file:apps/web/src/components/nav/nav-items.ts, file:apps/web/src/components/nav/queue-counts.ts, file:apps/web/src/api/events.ts, file:apps/web/src/router.tsx]
created: 2026-12-07T15:44:12.223Z
updated: 2026-12-07T15:44:12.223Z
---

Mobile app shell (swarm run 20261207-c82778 task #186 T2, 2026-12-07, apps/web). One pure destination list components/nav/nav-items.ts (NAV_ITEMS with tab/more/group/badge flags; pageTitle, activeItem, queueBadge "20+") drives BottomTabs (nav "Tabs", <1024px, fixed), SideNav (nav "Main", >=1024px, icons-only 1024-1279 with visually hidden labels) and MoreSheet (Sheet with the non-tab pages, user, Log out). Shell keeps the single useServerEvents + logout mutation and mounts ToastHost once. api/events.ts exposes an SSE connection store sseStatus/useSseStatus ("connecting" | "open" | "closed"; onerror -> closed even while EventSource retries); queries poll every 60 s (OFFLINE_REFETCH_MS) only when not "open". Queue badges use components/nav/queue-counts.ts (first page of the dog "unknown" track queue and unreviewed bark episodes, keys under analytics.trackList / audio.episodeList with view:"count" so SSE invalidation refreshes them and they never collide with infinite queries). Routes: / Home (?feed= via pages/home/home-search.ts), /live LivePage, /dogs/tag (?mode=guesses via pages/tag/tag-search.ts), /barks, /barks/review. The Shell imports analyticsStatusQuery from pages/health/AnalyticsCard.ts but overrides refetchInterval (SSE-driven).
