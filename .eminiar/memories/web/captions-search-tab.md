---
name: web/captions-search-tab
kind: decision
tags: []
related: [file:apps/web/src/pages/events/CaptionsTab.tsx, file:apps/web/src/pages/events/caption-search-math.ts, file:apps/web/src/pages/events/filters.ts, file:apps/web/src/api/events.ts, file:apps/web/src/api/keys.ts, file:apps/web/test/caption-search.test.tsx]
created: 2026-12-07T21:07:53.578Z
updated: 2026-12-07T21:07:53.578Z
---

Events page Captions tab (swarm run 20261207-ec5d04 task #236 S6, 2026-12-07, apps/web/src/pages/events/CaptionsTab.tsx + caption-search-math.ts). Third tab, always shown (coordinator: captions stay visible when the VLM is off; with no captions at all an empty state explains turning on Auto captions with a /settings link). URL keys: tab=captions, q (trimmed, max 100), subject=track|bark (NOT `kind`, which is the Barks tab's bark-kind filter; captionFilterQuery maps subject to the API's kind), behaviour, camera, from, to. Caption keys are read only by captionFilterQuery, so the Tracks and Barks tabs are never narrowed. Highlighting is a pure function: whole words whose diacritic-folded form starts with a captionSearchTokens token go in <mark>, never HTML. Row provenance is "Local|Gemini · model, prompt vN, relative time" (captionSourceLabel, PROVIDER_LABELS). The search box is debounced 300 ms. The "any captions?" probe (limit=1) runs only when a filtered result is empty. Keys: captions.search/searches/searchAny, summaries.all ["summaries"], stats.digest ["stats","digest"]; SSE caption.updated invalidates captions, summaries and the digest.
