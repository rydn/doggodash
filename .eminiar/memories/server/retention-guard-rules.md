---
name: server/retention-guard-rules
kind: decision
tags: [retention, storage, backup, phase-1]
related: [file:apps/server/src/retention/pass.ts, file:apps/server/src/retention/index.ts, file:apps/server/src/retention/usage.ts, file:apps/server/src/backup/index.ts]
created: 2026-12-03T22:34:12.216Z
updated: 2026-12-04T02:24:38.225Z
---

Retention/free-space guard rules (apps/server/src/retention, T9, 2026-12-04):
- Order per 5 min pass: age deletion (end_ms < now - retentionDays unless RetentionPolicy.isProtected; phase 1 = retain_until_ms > now; phase 2 default = anyPolicy(retainUntilPolicy, eventAwarePolicy): protected-class tracks ±10 s within eventRetentionDays, see vision/p10-retention-thumbnails-routes), then the free-space guard, then empty day dirs, stream_health > 90 d, one audit row "retention.pass" (only if something was deleted/failed/short), then PRAGMA incremental_vacuum(500) via sqlite.exec.
- Guard progress = max(statfs free, free at start + bytes actually unlinked), so APFS snapshots or lagging statfs can never make it delete all footage; re-statfs between 200-row batches. It ignores protection and age, deletes oldest by (end_ms, id) across cameras, target threshold + 10 GiB hysteresis.
- Never: a path in recorder.openFiles(), a stored path resolving outside recordings.dir, or anything at all when require_mount is set and not mounted / recordings.dir missing (a stale /Volumes dir on the internal disk would report the wrong free space and ENOENT unlinks would drop index rows).
- File first, row second (crash leaves a row without a file, never an unindexed file). Unlink errors other than ENOENT keep the row.
- Empty <cam>/<YYYY-MM-DD> dirs are removed only when older than yesterday UTC: ffmpeg's segment muxer does not create dirs (recorder pre-creates today+tomorrow) and yesterday's may still get the midnight-straddling segment.
- disk_low is sent when the guard deleted footage younger than retention, or on the transition into "short" only (a disk that stays full must not add an outbox row every pass).
- Keyset pagination on (end_ms, id) so protected/open rows never stall a batch loop.
