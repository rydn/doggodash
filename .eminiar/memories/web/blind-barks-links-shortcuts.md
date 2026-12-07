---
name: web/blind-barks-links-shortcuts
kind: decision
tags: []
related: [file:apps/web/src/pages/barks/held-out.ts, file:apps/web/src/components/ui/keyboard.ts, file:apps/web/test/router-harness.tsx, file:apps/web/src/pages/home/feed-math.ts]
created: 2026-12-07T16:23:06.958Z
updated: 2026-12-07T16:23:06.958Z
---

apps/web review fixes (swarm run 20261207-c82778 tasks #196-#199, 2026-12-07). (1) One bark blind-review rule: pages/barks/held-out.ts isEpisodeHeldOut (overlap with a held-out audio label span of the same camera, same as server audio/export.ts inHeldOut; open episode = runs to +inf; zero-length = its start ms) and isEpisodeBlind (spans undefined = blind). bark-queue isHeldOut aliases it; BarksHub and the Home feed (LiveFeed loads labelSpansQuery; feed-math isBlindBark/feedTitle 5th arg audioSpans; FeedRow blind prop) use it. Blind rows show "Bark (blind review)", no kind colour, no bark count, and link nowhere (the BarkDrawer/timeline reveal kind+confidence). Not done: the /events barks list and drawer still show kinds for held-out episodes (pre-existing). (2) Internal navigation uses TanStack <Link>, never <a href> (SPA state, undo, SSE, cache survive). Tests render pages in test/router-harness.tsx routerHarness(node) (memory router, page in the root route, splat route) and assert history.location after clicking. Track links from queues pass blind:true when the identity detail is held out or unknown. (3) Window keydown shortcuts must call components/ui/keyboard.ts isShortcutBlocked(e, root?): blocks modifiers, defaultPrevented, targets inside form controls/composite widgets (radiogroup, tablist, ...), and any open dialog not containing root (any dialog when no root).
