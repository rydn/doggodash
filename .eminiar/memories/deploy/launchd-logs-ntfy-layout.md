---
name: deploy/launchd-logs-ntfy-layout
kind: decision
tags: [deploy, launchd, ntfy, logging, go2rtc]
related: [file:deploy/install.sh, file:deploy/install-go2rtc.sh, file:deploy/newsyslog.d/doggodash.conf.template, file:deploy/ntfy/server.yml.template, file:deploy/README.md]
created: 2026-12-03T21:51:58.373Z
updated: 2026-12-03T21:51:58.373Z
---

Deploy layout (phase 1, deploy/): install.sh renders LaunchAgents com.doggodash.server and com.doggodash.ntfy from deploy/launchd/*.plist.template (XML-escaped, checked with plutil -lint) into <data dir>/deploy and ~/Library/LaunchAgents; go2rtc and ffmpeg recorders have no plists (the server supervises them). Logs live in a separate log dir (default ~/Library/Logs/DoggoDash), NOT <data_dir>/logs, because newsyslog.conf cannot quote file names and the default data dir contains a space ("Application Support"). The server writes server.log itself via DOGGODASH_LOG_FILE and must reopen it when the path's inode changes (newsyslog uses flags BN: no signal, no compression, no turnover line); launchd stdout/stderr go to server.out.log. ntfy listens on 127.0.0.1:2586 only (deny-all, no attachments, no upstream relay) and is exposed to phones with `tailscale serve --https=8443`, instead of binding the Tailscale IP (which fails at boot if ntfy starts before tailscaled). install-go2rtc.sh pins v1.10.0 by archive sha256; dev/integration binary goes to the gitignored .dev-data/bin/go2rtc. deploy/test.sh is the self-test (shellcheck, render, plutil, tampered-archive refusal).
