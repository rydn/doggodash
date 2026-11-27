# apps/server

Node + TypeScript (Fastify) server: HTTP API, SQLite, recorder supervisor, retention, PTZ,
push-to-talk signalling and auth. It is the only process that talks to go2rtc and the Rust daemon.

Empty in phase 0. Phase 1 (live viewing and recording) fills it; see
`docs/implementation_plan.md`. It has no `package.json` yet, so pnpm ignores it.
