import { type DbHandle, settings as settingsTable } from "@doggodash/db";
import {
  type CameraConfig,
  loadCameraConfig,
  loadServerConfig,
  resolveCameraConfigPath,
  resolveServerConfigPath,
  type ServerConfig,
  type Settings,
  type SettingsPatch,
  settingsFromServerConfig,
  settingsSchema,
} from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { Clock } from "./scheduler.js";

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
} as const;

type LeafKey = keyof typeof LEAVES;

function flatten(patch: SettingsPatch): [LeafKey, unknown][] {
  const out: [LeafKey, unknown][] = [];
  if (patch.retentionDays !== undefined) out.push(["retentionDays", patch.retentionDays]);
  if (patch.minFreeGib !== undefined) out.push(["minFreeGib", patch.minFreeGib]);
  if (patch.minFreePercent !== undefined) out.push(["minFreePercent", patch.minFreePercent]);
  const n = patch.notify;
  if (n?.cameraOffline !== undefined) out.push(["notify.cameraOffline", n.cameraOffline]);
  if (n?.diskLow !== undefined) out.push(["notify.diskLow", n.diskLow]);
  if (n?.recorderDegraded !== undefined) out.push(["notify.recorderDegraded", n.recorderDegraded]);
  return out;
}

/** Effective runtime settings: settings row > server config yaml > default. */
export function getEffectiveSettings(handle: DbHandle, base: Settings): Settings {
  const rows = handle.db.select().from(settingsTable).all();
  const result: Settings = { ...base, notify: { ...base.notify } };
  for (const row of rows) {
    if (!(row.key in LEAVES)) continue;
    const key = row.key as LeafKey;
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      continue;
    }
    const parsed = LEAVES[key].safeParse(value);
    if (!parsed.success) continue;
    if (key.startsWith("notify.")) {
      const leaf = key.slice("notify.".length) as keyof Settings["notify"];
      result.notify[leaf] = parsed.data as boolean;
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
  readonly #listeners = new Set<(s: Settings) => void>();

  constructor(handle: DbHandle, config: ServerConfig, clock: Clock) {
    this.#handle = handle;
    this.#base = settingsFromServerConfig(config);
    this.#clock = clock;
  }

  /** The yaml layer (what a reset would return to). */
  get defaults(): Settings {
    return { ...this.#base, notify: { ...this.#base.notify } };
  }

  get(): Settings {
    return getEffectiveSettings(this.#handle, this.#base);
  }

  /** Store the given fields as settings rows and return the effective settings. */
  patch(patch: SettingsPatch): Settings {
    const now = this.#clock.now();
    const { db } = this.#handle;
    db.transaction((tx) => {
      for (const [key, value] of flatten(patch)) {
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
