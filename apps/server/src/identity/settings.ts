// Identity settings (settings.analytics.identity, design-6) mapped onto the pure modules'
// settings, the gallery revision (settings row "identity.galleryRev", outside the settings
// leaves so SettingsStore ignores it) and the embedder model key the gallery is keyed by.
import { type Db, settings as settingsTable } from "@doggodash/db";
import { defaultIdentitySettings, type IdentitySettings, type Settings } from "@doggodash/shared";
import type { EmbedModelInfo } from "@doggodash/shared/daemon";
import { eq } from "drizzle-orm";
import type { PlayingSettings } from "../activity/interactions.js";
import type { KinematicsSettings } from "../activity/kinematics.js";
import type { VisitSettings } from "../activity/zone-visits.js";
import type { MatcherSettings } from "./matcher.js";

/** What identity reads the settings through (SettingsStore). */
export interface IdentitySettingsSource {
  get(): Settings;
  onChange?(listener: (s: Settings) => void): () => void;
}

export function identitySettings(source: IdentitySettingsSource): IdentitySettings {
  return source.get().analytics.identity ?? defaultIdentitySettings();
}

export function matcherSettings(s: IdentitySettings): MatcherSettings {
  return {
    minGallery: s.minGallery,
    minScore: s.minScore,
    minMargin: s.minMargin,
    minVotes: s.minVotes,
    minShare: s.minShare,
  };
}

export function kinematicsSettings(s: IdentitySettings): Partial<KinematicsSettings> {
  return { walkSpeed: s.walkSpeed, runSpeed: s.runSpeed, minSegmentMs: s.minSegmentMs };
}

export function playingSettings(s: IdentitySettings): Partial<PlayingSettings> {
  return {
    closeBl: s.closeBl,
    relSpeedBl: s.relSpeedBl,
    minPlayMs: s.minPlayMs,
    walkSpeed: s.walkSpeed,
  };
}

export function visitSettings(s: IdentitySettings): VisitSettings {
  return { visitGapMs: s.visitGapMs, transitionGapMs: s.transitionGapMs };
}

/** Everything activity derivation reads. */
export interface DeriveSettings {
  kinematics: Partial<KinematicsSettings>;
  playing: Partial<PlayingSettings>;
  visits: VisitSettings;
}

export function deriveSettings(s: IdentitySettings): DeriveSettings {
  return {
    kinematics: kinematicsSettings(s),
    playing: playingSettings(s),
    visits: visitSettings(s),
  };
}

/** A change of these rebuilds the gallery and re-identifies tracks. */
export function matcherKey(s: IdentitySettings): string {
  return JSON.stringify([matcherSettings(s), s.galleryFromCorrections, s.enabled]);
}

/** A change of these re-derives activity. */
export function deriveKey(s: IdentitySettings): string {
  return JSON.stringify(deriveSettings(s));
}

/**
 * The stored `model` of an embedding: "fake" for the fake embedder, else "<name>:<sha12>" so a
 * new model file never mixes with the old one's gallery.
 */
export function modelKey(info: Pick<EmbedModelInfo, "name" | "sha256">): string {
  return info.name === "fake" ? "fake" : `${info.name}:${info.sha256.slice(0, 12)}`;
}

export const GALLERY_REV_KEY = "identity.galleryRev";

export function readGalleryRev(db: Db): number {
  const row = db
    .select({ value: settingsTable.value })
    .from(settingsTable)
    .where(eq(settingsTable.key, GALLERY_REV_KEY))
    .get();
  if (!row) return 0;
  const n = Number(JSON.parse(row.value));
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** Increments and returns the gallery revision. */
export function bumpGalleryRev(db: Db, nowMs: number): number {
  const rev = readGalleryRev(db) + 1;
  const value = JSON.stringify(rev);
  db.insert(settingsTable)
    .values({ key: GALLERY_REV_KEY, value, updatedMs: nowMs })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value, updatedMs: nowMs } })
    .run();
  return rev;
}
