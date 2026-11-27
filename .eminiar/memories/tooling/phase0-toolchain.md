---
name: tooling/phase0-toolchain
kind: decision
tags: [tooling, node, rust, phase0]
related: []
created: 2026-11-27T12:52:35.476Z
updated: 2026-11-27T12:52:35.476Z
---

DoggoDash toolchain (phase 0 design, 2026-11-27). Node 26 LTS, not the dev Mac's Node 25: Node 25 is odd and EOL, and vitest 5's engines exclude it. engines ">=26.13.0 <27", .node-version 26.13.1, pnpm useNodeVersion 26.13.1, packageManager pnpm@10.27.0. TypeScript 6.0.3 (strict, NodeNext, noUncheckedIndexedAccess, exactOptionalPropertyTypes, erasableSyntaxOnly); TS 7 native was deferred. Biome 2.6.10 replaces ESLint+Prettier. Vitest 5.1.2 and tsx 4.23.15. No just/make: root pnpm scripts (lint, typecheck, test, format, check) also call cargo. Rust: toolchain 1.99.1 pinned in rust-toolchain.toml, edition 2024, resolver 3, rust-version 1.92, workspace lints with clippy all=deny and pedantic=warn plus -D warnings in CI, unsafe_code forbid. ort pinned "=2.0.0-rc.15" (coreml feature only on macOS). cargo-deny for code licences; models/MODELS.md for model licences. The camera secrets file is config/cameras.local.yaml (gitignored, must be 0600, zod-validated in @doggodash/shared, everything passes through redact()). Spikes live in spikes/<name>/ with README.md, results.md, gitignored out/ and small committed fixtures/. Full design is on the swarm run 20261127-02cbcf blackboard keys design and design-2.
