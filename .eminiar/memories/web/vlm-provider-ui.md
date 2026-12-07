---
name: web/vlm-provider-ui
kind: decision
tags: []
related: [file:apps/web/src/pages/settings/VlmFields.tsx, file:apps/web/src/pages/settings/ProviderNotice.tsx, file:apps/web/src/components/captions/caption-math.ts, file:apps/web/src/components/captions/CaptionBlock.tsx, file:apps/web/src/pages/health/ModelsCard.tsx, file:apps/web/test/vlm-providers.test.tsx]
created: 2026-12-07T21:41:49.433Z
updated: 2026-12-07T21:41:49.433Z
---

Web caption-provider UI (swarm run 20261207-ec5d04 task #244 S9, 2026-12-07). settings/VlmFields.tsx: one SegmentedControl Off/Local/Google Gemini sets both enabled and provider (pickedProvider = captionsOn ? provider : off; Off only sets enabled false). Local disabled when status.localSupported false, Gemini disabled when status.gemini.allowed false (unknown status = not blocked). Choosing Gemini without a stored acknowledgement opens ProviderNotice.tsx (Sheet); accepting only marks the DRAFT (gemini.acknowledgedMs = Date.now()), and vlmPatch sends geminiAcknowledge:true with the normal Save, only when next.provider is gemini and the saved ack is null; vlmProblem refuses gemini without an ack. Gemini key is write-only: an uncontrolled password input read via ref inside a no-variables useMutation, cleared before the PUT, never in React state/query cache/mutation variables; Enter in it saves the key, not the form. Test connection posts {provider} of the picker. "Write the digest as prose" (digestProse) lives in VlmFields, not StatsFields. captionSourceLabel/PROVIDER_LABELS ("Local"/"Gemini") moved to components/captions/caption-math.ts and re-exported from pages/events/caption-search-math.ts; used by CaptionBlock ("Written by Gemini · model"), FeedCaption (" · Local · model" suffix, tolerant of missing provider/model), CaptionsTab rows, and ModelsCard (row title vlmRowTitle "Auto captions · Gemini", summary includes Gemini calls of cap). Tests: apps/web/test/vlm-providers.test.tsx.
