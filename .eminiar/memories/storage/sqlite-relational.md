---
name: storage/sqlite-relational
kind: decision
tags: [storage, sqlite, architecture]
related: []
created: 2026-11-27T12:34:03.342Z
updated: 2026-11-27T12:34:03.342Z
---

DoggoDash uses SQLite for relational data storage (cameras, recording segment index, detections/tracks/events, bark episodes, dog identities, labels, settings). Decided by the user on 2026-11-27 during planning. Node/TypeScript owns the database; the Rust analytics daemon sends events to Node rather than writing to it directly, unless the plan later justifies otherwise. Time-series statistics should be computed from SQLite (rollup tables / materialised aggregates) rather than introducing Postgres/TimescaleDB; a separate analytics engine (e.g. DuckDB reading SQLite) is allowed only as an optional add-on.
