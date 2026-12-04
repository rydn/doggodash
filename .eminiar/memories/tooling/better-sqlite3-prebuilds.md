---
name: tooling/better-sqlite3-prebuilds
kind: fact
tags: []
related: [file:pnpm-workspace.yaml, file:packages/db/package.json, file:.github/workflows/ci.yml]
created: 2026-12-03T21:48:46.837Z
updated: 2026-12-03T21:48:46.837Z
---

better-sqlite3 13.2.0 (pinned for packages/db and apps/server) ships N-API prebuilds inside the npm tarball (prebuilds/{darwin,linux,linuxmusl,win32}-{arm64,x64}.node, napi_register_module_v1), so it loads under Node 26.13.1 (ABI 147) with no compiler; the GitHub release has no assets, but that does not matter. Its binding.gyp makes the implicit node-gyp install step a no-op when a prebuild exists and compiles SQLite from source otherwise; it stays in pnpm-workspace.yaml onlyBuiltDependencies for that fallback. A forced source build (node-gyp rebuild --force_build=1, Xcode CLT, Node 26.13.1) was verified on 2026-12-03 (~13 s, SQLite 3.54.1). No node:sqlite fallback needed. esbuild is listed in ignoredBuiltDependencies (binary comes from optional deps). CI runs a smoke step opening :memory: after install.
