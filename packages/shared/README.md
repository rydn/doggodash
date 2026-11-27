# @doggodash/shared

Code shared by the server, tools and spikes. Phase 0 holds the local camera config:

- `cameraConfigSchema`: the strict zod schema for `config/cameras.local.yaml`
  (template: `config/cameras.example.yaml`).
- `loadCameraConfig(path?)`: reads the file (or `$DOGGODASH_CAMERAS`), refuses a file that group
  or other users can read, and returns the typed config.
- `rtspUrl(camera, "main" | "sub")`: builds a credential-bearing RTSP URL. Never print it raw.
- `redact(text, secrets)` / `configSecrets(config)`: mask credentials in anything that is logged
  or written to disk.

The package exports `src/index.ts` directly; there is no build step.
