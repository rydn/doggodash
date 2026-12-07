---
name: web/daily-digest-ui
kind: decision
tags: []
related: [file:apps/web/src/pages/digest/DigestPage.tsx, file:apps/web/src/pages/digest/digest-math.ts, file:apps/web/src/pages/home/DigestCards.tsx, file:apps/web/src/router.tsx, file:apps/web/src/pages/settings/index.tsx]
created: 2026-12-07T21:44:21.093Z
updated: 2026-12-07T21:44:21.093Z
---

Daily digest web UI (swarm run 20261207-ec5d04 task #237 S7, 2026-12-07, apps/web). Routes /digest (today) and /digest/$day both render React.lazy(pages/digest/index.js) -> own "digest-*.js" chunk; router imports only the eager pages/digest/digest-math.ts (parseDigestDay). Home DigestCards (pages/home/DigestCards.tsx) sit above TodayCards: "Today so far" (headline, first 3 lines, one Chip per digest dog) and "Yesterday" (headline), each with a "Read" Link to /digest/$day; yesterday's day = addDays(today digest's day, -1). Query keys [...queryKeys.stats.digest(), day ?? "today"] (pages/digest/queries.ts), so stats.updated and caption.updated refresh them. Blindness: names only for dogKey > 0 via GET /api/dogs; key -2 is a grey card "Hidden during blind review" (digestDogLook). Prose (digest.prose) renders below the facts, never instead of them, labelled "Written by " + captionSourceLabel(prose) + ", can be wrong" (components/captions/caption-math.ts labels Local/Gemini). The only "Write the digest as prose" toggle is in settings/VlmFields (S9). Settings: notify.dailyDigest is in settingsPatch's notify loop; "Send the evening digest at" select in the Notifications card writes stats.digestHour (statsPatch handles digestHour). Nav: "Daily digest" /digest, group Overview, More sheet. Barks are always counted on the page (household card, longest bout -> bark drawer, "Every bark of the day").
