---
name: privacy/public-repo-no-network-details
kind: constraint
tags: [privacy, git, security]
related: []
created: 2026-11-27T13:32:51.389Z
updated: 2026-11-27T13:36:15.189Z
---

The GitHub repo rydn/doggodash is PUBLIC (user decision, real date 2026-12-03: keep it public and scrub). Never commit home-network or device details: camera/router IP addresses (192.168.x.x LAN), MAC addresses, router/Deco layout, the camera account username, camera passwords or hashes, device serials/hardware ids, or exact firmware build strings. Committed docs, memories, fixtures and results use placeholders (e.g. <garden-1-host>, <camera-account>, <router>), and refer to config/cameras.local.yaml (gitignored, chmod 600) for real values. Camera ids garden-1 / garden-2 and the model name Tapo C530WS are fine to commit. A privacy check enforces this: scripts/check-private.mjs (`pnpm check-private`, first step of `pnpm check` and of the CI ts job; tests in scripts/check-private.test.mjs via `pnpm test:scripts`). It scans tracked + staged + untracked-not-ignored text files for RFC 1918 IPv4 (RFC 5737 doc ranges 192.0.2/198.51.100/203.0.113 are allowed, use them in tests), MAC addresses, "Build NNNNNN" firmware strings, and any host/username/password from config/cameras.local.yaml when present; it prints only file:line and rule. Write firmware as "1.4.x" at most.
