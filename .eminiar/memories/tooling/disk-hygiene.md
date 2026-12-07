---
name: tooling/disk-hygiene
kind: constraint
tags: []
related: []
created: 2026-12-07T18:45:40.494Z
updated: 2026-12-07T18:45:40.494Z
---

Disk hygiene (2026-12-07): the dev Mac's internal disk filled to 1.1 GB free during phase 6. The causes were per-task CARGO_TARGET_DIRs left in target/ (t11x, p4-*, fix127: about 15 GB) and full repo copies with their own target/ in the session scratchpad (scratchpad/repo was 40 GB). Workers must not make full repo copies or per-task target dirs; use the main tree's target/. When a separate target dir is unavoidable, delete it at the end of the task. User data lives on /Volumes/media (server.local.yaml), but ~/DoggoDash-local (33 GB) holds the first real-camera run's data: never delete it without asking the user.
