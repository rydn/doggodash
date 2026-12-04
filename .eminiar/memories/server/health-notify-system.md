---
name: server/health-notify-system
kind: decision
tags: [health, notify, ntfy, system, phase1]
related: [file:apps/server/src/notify/index.ts, file:apps/server/src/notify/policy.ts, file:apps/server/src/notify/ntfy.ts, file:apps/server/src/health/index.ts, file:apps/server/src/health/machine.ts, file:apps/server/src/health/streams.ts, file:apps/server/src/system/index.ts, file:apps/server/src/system/audit.ts]
created: 2026-12-03T22:34:49.808Z
updated: 2026-12-03T22:34:49.808Z
---

apps/server health, notify and system areas (phase 1 T12, 2026-12-04).

Notify (src/notify): every notification is a notifications row first, then sent to ntfy (POST <ntfy_url>/<topic>, headers Title (RFC 2047 encoded when not ASCII), Priority, Tags, Authorization: Bearer $DOGGODASH_NTFY_TOKEN). The schema has no last-attempt column, so retry timing is derived: due = ts_ms + sum of backoff(1..attempts), backoff 5 s doubling to 10 min, max 10 attempts, unsent rows older than 24 h are not tried. Rows that are deliberately not sent keep attempts = 0 and error "not sent: ..." (ntfy not configured / turned off in settings / same dedupe key sent or pending within 30 min); pending = (attempts 0 and error null) or (0 < attempts < 10). Settings toggles gate kinds: cameraOffline -> camera_offline/camera_online, diskLow -> disk_low, recorderDegraded -> recorder_degraded/recording_stalled; other kinds always go. A pass stops at the first failure. sendTest throws HttpError 409 ntfy_not_configured / 502 notify_failed and the route sends it with sendError (the central error handler hides 5xx messages). Notify prunes its own rows after 90 days; stream_health cleanup belongs to retention (T9).

Health (src/health): polls go2rtc /api/streams every 5 s. A producer that is only {url} is configured but not connected; connected ones carry format_name/remote_addr/bytes_recv (bytes_recv omitted while 0). The raw response holds camera URLs with credentials: never log or store it. A camera is healthy in a poll when main or sub received bytes or the recorder's lastSegmentEndMs moved. Machine (machine.ts, pure): unknown->online on the first healthy poll; offline after offline_after_s without health (sinceMs = last healthy time); back online after online_after_s of uninterrupted health; the camera_offline alert fires once offline has lasted notify_after_s and the camera is still down; camera_online "recovered after N" only follows an alert. When go2rtc does not answer, camera state is held and health stays "running" with detail "go2rtc stream API unreachable" (go2rtc reports its own failure). Heartbeats: per camera-stream minute bucket, written (UPSERT) when a poll lands in the next minute and on stop(); state = worst seen in the minute (offline > degraded > online > idle). Disabled cameras: status unknown, streams idle, no alerts.

System (src/system): PATCH /api/cameras/:id applies enabled changes serialised: disable = recorder.stopCamera then go2rtc.reload; enable = go2rtc.reload then recorder.startCamera; name/sortOrder never reload go2rtc. SystemService gained updateCamera() and systemStatus(). Settings PATCH and camera PATCH write audit rows with detail {changes: {field: {from, to}}}.
