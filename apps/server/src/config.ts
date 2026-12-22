import { type DbHandle, settings as settingsTable } from "@doggodash/db";
import {
  type CameraConfig,
  loadCameraConfig,
  loadServerConfig,
  mergeAudioSettings,
  mergeIdentitySettings,
  mergeStatsSettings,
  resolveCameraConfigPath,
  resolveServerConfigPath,
  type ServerConfig,
  type Settings,
  type SettingsPatch,
  settingsFromServerConfig,
  settingsSchema,
  type VlmPlatform,
  withVlmProvider,
} from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { Clock } from "./scheduler.js";
import { vlmPlatform } from "./vlm/platform.js";

export interface LoadedConfig {
  server: ServerConfig;
  cameras: CameraConfig;
  serverConfigPath: string;
  cameraConfigPath: string;
}

/**
 * Load the server config ($DOGGODASH_SERVER_CONFIG or config/server.local.yaml) and the camera
 * config ($DOGGODASH_CAMERAS or config/cameras.local.yaml; refused unless mode 0600).
 */
export function loadConfig(paths: { server?: string; cameras?: string } = {}): LoadedConfig {
  const serverConfigPath = resolveServerConfigPath(paths.server);
  const cameraConfigPath = resolveCameraConfigPath(paths.cameras);
  return {
    server: loadServerConfig(serverConfigPath),
    cameras: loadCameraConfig(cameraConfigPath),
    serverConfigPath,
    cameraConfigPath,
  };
}

/** One settings row per leaf (JSON value); rows that fail validation are ignored. */
const LEAVES = {
  retentionDays: settingsSchema.shape.retentionDays,
  minFreeGib: settingsSchema.shape.minFreeGib,
  minFreePercent: settingsSchema.shape.minFreePercent,
  "notify.cameraOffline": settingsSchema.shape.notify.shape.cameraOffline,
  "notify.diskLow": settingsSchema.shape.notify.shape.diskLow,
  "notify.recorderDegraded": settingsSchema.shape.notify.shape.recorderDegraded,
  "notify.anomalies": settingsSchema.shape.notify.shape.anomalies,
  "notify.longBark": settingsSchema.shape.notify.shape.longBark,
  "notify.unknownAnimal": settingsSchema.shape.notify.shape.unknownAnimal,
  "analytics.classes": settingsSchema.shape.analytics.shape.classes,
  "analytics.minScore": settingsSchema.shape.analytics.shape.minScore,
  "analytics.threshold": settingsSchema.shape.analytics.shape.threshold,
  "analytics.minArea": settingsSchema.shape.analytics.shape.minArea,
  "analytics.maxArea": settingsSchema.shape.analytics.shape.maxArea,
  "analytics.eventRetentionDays": settingsSchema.shape.analytics.shape.eventRetentionDays,
  "analytics.protectedClasses": settingsSchema.shape.analytics.shape.protectedClasses,
  "analytics.trackRetentionDays": settingsSchema.shape.analytics.shape.trackRetentionDays,
  "analytics.sampleRetentionDays": settingsSchema.shape.analytics.shape.sampleRetentionDays,
  "analytics.spoolMaxMb": settingsSchema.shape.analytics.shape.spoolMaxMb,
  // One row for the whole audio object: a patch is merged into the current value first.
  "analytics.audio": settingsSchema.shape.analytics.shape.audio,
  // The same for identity (phase 4) and its embed settings.
  "analytics.identity": settingsSchema.shape.analytics.shape.identity,
  // One row for the whole stats object (phase 5), merged like audio.
  stats: settingsSchema.shape.stats,
  // Phase 6: the VLM settings, one row, written only through PATCH /api/vlm/settings (setRoot).
  vlm: settingsSchema.shape.vlm,
  // Phase 6: the retention profiles, one row, written only through PATCH /api/storage/retention.
  retention: settingsSchema.shape.retention,
} as const;

/** Root settings that settingsPatchSchema leaves out: each has its own route and is replaced whole. */
export type RootLeaf = "vlm" | "retention";

type LeafKey = keyof typeof LEAVES;

/**
 * `current` is the effective settings the patch applies to (partial audio, identity and stats
 * patches merge).
 */
function flatten(patch: SettingsPatch, current: Settings): [LeafKey, unknown][] {
  const out: [LeafKey, unknown][] = [];
  if (patch.retentionDays !== undefined) out.push(["retentionDays", patch.retentionDays]);
  if (patch.minFreeGib !== undefined) out.push(["minFreeGib", patch.minFreeGib]);
  if (patch.minFreePercent !== undefined) out.push(["minFreePercent", patch.minFreePercent]);
  // The patch schemas are strict, so every notify and analytics key names a leaf.
  for (const [key, value] of Object.entries(patch.notify ?? {})) {
    if (value !== undefined) out.push([`notify.${key}` as LeafKey, value]);
  }
  const { audio, identity, ...analytics } = patch.analytics ?? {};
  for (const [key, value] of Object.entries(analytics)) {
    if (value !== undefined) out.push([`analytics.${key}` as LeafKey, value]);
  }
  if (audio !== undefined) {
    out.push(["analytics.audio", mergeAudioSettings(current.analytics.audio, audio)]);
  }
  if (identity !== undefined) {
    out.push(["analytics.identity", mergeIdentitySettings(current.analytics.identity, identity)]);
  }
  if (patch.stats !== undefined)
    out.push(["stats", mergeStatsSettings(current.stats, patch.stats)]);
  return out;
}

/**
 * Effective runtime settings: settings row > server config yaml > default. `platform` fills the
 * provider of VLM rows stored before caption providers (local on macOS arm64 and Linux x64, off
 * elsewhere; never gemini).
 */
export function getEffectiveSettings(
  handle: DbHandle,
  base: Settings,
  platform: VlmPlatform = vlmPlatform(),
): Settings {
  const rows = handle.db.select().from(settingsTable).all();
  const result: Settings = structuredClone(base);
  for (const row of rows) {
    if (!(row.key in LEAVES)) continue;
    const key = row.key as LeafKey;
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      continue;
    }
    // VLM rows stored before caption providers have no provider: the platform default.
    if (key === "vlm") value = withVlmProvider(value, platform);
    const parsed = LEAVES[key].safeParse(value);
    if (!parsed.success) continue;
    if (key.startsWith("notify.")) {
      const leaf = key.slice("notify.".length) as keyof Settings["notify"];
      result.notify[leaf] = parsed.data as boolean;
    } else if (key.startsWith("analytics.")) {
      const leaf = key.slice("analytics.".length);
      (result.analytics as unknown as Record<string, unknown>)[leaf] = parsed.data;
    } else {
      (result as unknown as Record<string, unknown>)[key] = parsed.data;
    }
  }
  return result;
}

/** Runtime settings backed by the settings table, with change listeners. */
export class SettingsStore {
  readonly #handle: DbHandle;
  readonly #base: Settings;
  readonly #clock: Clock;
  readonly #platform: VlmPlatform;
  readonly #listeners = new Set<(s: Settings) => void>();

  /** `platform` (tests inject it) picks the default caption provider: vlm/platform.ts. */
  constructor(
    handle: DbHandle,
    config: ServerConfig,
    clock: Clock,
    platform: VlmPlatform = vlmPlatform(),
  ) {
    this.#handle = handle;
    this.#platform = platform;
    this.#base = settingsFromServerConfig(config, platform);
    this.#clock = clock;
  }

  /** The yaml layer (what a reset would return to). */
  get defaults(): Settings {
    return structuredClone(this.#base);
  }

  get(): Settings {
    return getEffectiveSettings(this.#handle, this.#base, this.#platform);
  }

  /** Store the given fields as settings rows and return the effective settings. */
  patch(patch: SettingsPatch): Settings {
    const now = this.#clock.now();
    const { db } = this.#handle;
    const leaves = flatten(patch, this.get());
    db.transaction((tx) => {
      for (const [key, value] of leaves) {
        const json = JSON.stringify(LEAVES[key].parse(value));
        tx.insert(settingsTable)
          .values({ key, value: json, updatedMs: now })
          .onConflictDoUpdate({ target: settingsTable.key, set: { value: json, updatedMs: now } })
          .run();
      }
    });
    const next = this.get();
    for (const listener of this.#listeners) listener(next);
    return next;
  }

  /** Replace a root setting that has its own route (validated; stored as one row). */
  setRoot<K extends RootLeaf>(key: K, value: Settings[K]): Settings {
    const now = this.#clock.now();
    const json = JSON.stringify(LEAVES[key].parse(value));
    this.#handle.db
      .insert(settingsTable)
      .values({ key, value: json, updatedMs: now })
      .onConflictDoUpdate({ target: settingsTable.key, set: { value: json, updatedMs: now } })
      .run();
    const next = this.get();
    for (const listener of this.#listeners) listener(next);
    return next;
  }

  /** Remove a stored override so the yaml value applies again. */
  reset(key: LeafKey): Settings {
    this.#handle.db.delete(settingsTable).where(eq(settingsTable.key, key)).run();
    const next = this.get();
    for (const listener of this.#listeners) listener(next);
    return next;
  }

  /** Called after every change; returns an unsubscribe function. */
  onChange(listener: (s: Settings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
