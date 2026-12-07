// Digest prose (docs/summaries-design.md 8.6): optional, off by default (vlm.digestProse), made
// only while captions are on (captionsOn). The deterministic digest text stays the source of
// truth; the prose sits beside it, labelled, and never replaces a fact.
//
// Privacy and blindness:
// - The provider gets text only: the digest's own blind-safe wording (headline, lines, dog and
//   camera lines) without the hidden line or the hidden card, with every dog and camera name
//   replaced by a placeholder ([DOG1], [CAM1]). Placeholders are mapped back afterwards.
// - An answer is accepted only if every bracket token in it is a known placeholder, it holds no
//   link, and the result fits DIGEST_PROSE_MAX_LENGTH. Any failure keeps prose null.
// - A stored prose is shown only while no held-out span over its day changed after it was made,
//   and only if it names no dog the current digest does not name.
//
// Made for a closed day on its first request and for today at the evening task, at most once per
// day and provider per process (failures are not retried), stored in digest_prose and pruned
// after DIGEST_PROSE_KEEP_DAYS.
import { audioLabelSpans, type DbHandle, digestProse, identitySpans } from "@doggodash/db";
import {
  type CaptionProvider,
  captionsOn,
  DIGEST_PROSE_MAX_LENGTH,
  type DigestProse,
  type VlmSettings,
} from "@doggodash/shared";
import { and, eq, gt, lt, max } from "drizzle-orm";
import type { Logger } from "../log.js";
import { addDays, type DayKey, dayBounds } from "../stats/time.js";
import type { VlmService } from "../vlm/index.js";
import type { BuiltDigest } from "./build.js";
import { HIDDEN_LINE } from "./text.js";

/** Stored prose older than this many days is deleted (and never made). */
export const DIGEST_PROSE_KEEP_DAYS = 90;
/** One prose call may take at most this long. */
export const PROSE_TIMEOUT_MS = 120_000;
/** The digest_prose.model CHECK. */
const MODEL_NAME_MAX = 100;

const DOG_KEY_HIDDEN = -2;

/** Facts with names replaced by placeholders, and the way back. */
export interface Placeholders {
  facts: string[];
  /** "[DOG1]" -> "Dog A". */
  tokens: Map<string, string>;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The digest's wording as fact lines, names replaced in one pass (longest name first, so a name
 * inside another is never split). The hidden line and the hidden card never go out.
 */
export function withPlaceholders(built: BuiltDigest): Placeholders {
  const { text, names, digest } = built;
  const byName = new Map<string, string>();
  const tokens = new Map<string, string>();
  let dogN = 0;
  for (const d of digest.dogs) {
    const name = d.dogKey > 0 ? names.dogs.get(d.dogKey) : undefined;
    if (name === undefined || name.trim() === "" || byName.has(name)) continue;
    const token = `[DOG${++dogN}]`;
    byName.set(name, token);
    tokens.set(token, name);
  }
  let camN = 0;
  for (const c of digest.cameras) {
    const name = names.cameras.get(c.cameraId);
    if (name === undefined || name.trim() === "" || byName.has(name)) continue;
    const token = `[CAM${++camN}]`;
    byName.set(name, token);
    tokens.set(token, name);
  }
  const raw = [
    text.headline,
    ...text.lines.filter((l) => l !== HIDDEN_LINE),
    ...digest.dogs.filter((d) => d.dogKey !== DOG_KEY_HIDDEN).map((d) => d.line),
    ...text.cameraLines,
  ];
  if (byName.size === 0) return { facts: raw, tokens };
  const pattern = new RegExp(
    [...byName.keys()]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join("|"),
    "g",
  );
  return { facts: raw.map((l) => l.replace(pattern, (m) => byName.get(m) ?? m)), tokens };
}

/** The whole prompt the provider gets (text only; the answer is JSON {prose}). */
export function proseInput(facts: readonly string[]): string {
  return [
    "Write a short, friendly summary of this household's day with its dogs for the owner.",
    "Use only the facts below. Do not add facts, numbers, times, names or advice.",
    "Keep placeholders such as [DOG1] and [CAM1] exactly as written: they stand for names.",
    `No links. At most three sentences and ${DIGEST_PROSE_MAX_LENGTH} characters.`,
    'Answer as JSON: {"prose": "..."}.',
    "",
    "Facts:",
    ...facts.map((f) => `- ${f}`),
  ].join("\n");
}

const LINK_RE =
  /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:|\b[a-z0-9-]+\.(?:com|net|org|io|dev|app|ai|co|info|me|ly|gg|xyz|uk|de)\b|\b[a-z0-9-]+\.[a-z]{2,24}\//i;

/**
 * The prose to store, names mapped back; null when it must be dropped: empty, a link, a bracket
 * token that is not a known placeholder, or too long once names are back.
 */
export function acceptProse(answer: string, tokens: ReadonlyMap<string, string>): string | null {
  const text = answer.replace(/\s+/g, " ").trim();
  if (text === "" || LINK_RE.test(text)) return null;
  let unknown = false;
  const restored = text.replace(/\[[^\]]*\]/g, (m) => {
    const name = tokens.get(m);
    if (name === undefined) unknown = true;
    return name ?? m;
  });
  if (unknown) return null;
  // A stray bracket left over (an unclosed "[DOG1") is not accepted either.
  if (/[[\]]/.test(text.replace(/\[[^\]]*\]/g, ""))) return null;
  if (restored.length > DIGEST_PROSE_MAX_LENGTH) return null;
  return restored;
}

/** The provider whose prose a digest shows: null while prose is off. */
export function proseProvider(s: VlmSettings): CaptionProvider | null {
  return s.digestProse && s.provider !== "off" ? s.provider : null;
}

export function readProse(
  handle: DbHandle,
  day: DayKey,
  provider: CaptionProvider,
): DigestProse | null {
  const row = handle.db
    .select()
    .from(digestProse)
    .where(and(eq(digestProse.day, day), eq(digestProse.provider, provider)))
    .get();
  return row === undefined
    ? null
    : { text: row.text, provider: row.provider, model: row.model, createdMs: row.createdMs };
}

export function writeProse(handle: DbHandle, day: DayKey, prose: DigestProse): void {
  const values = { day, ...prose, model: prose.model.slice(0, MODEL_NAME_MAX) };
  handle.db
    .insert(digestProse)
    .values(values)
    .onConflictDoUpdate({
      target: [digestProse.day, digestProse.provider],
      set: { model: values.model, text: values.text, createdMs: values.createdMs },
    })
    .run();
}

export function deleteProse(handle: DbHandle, day: DayKey, provider: CaptionProvider): void {
  handle.db
    .delete(digestProse)
    .where(and(eq(digestProse.day, day), eq(digestProse.provider, provider)))
    .run();
}

/** Delete prose of days before `beforeDay`; returns how many rows went. */
export function pruneProse(handle: DbHandle, beforeDay: DayKey): number {
  return handle.db.delete(digestProse).where(lt(digestProse.day, beforeDay)).run().changes;
}

/** The last change of a held-out span (identity or audio) overlapping [from, to); null: none. */
export function lastHeldOutChangeMs(handle: DbHandle, from: number, to: number): number | null {
  const ids = handle.db
    .select({ at: max(identitySpans.updatedMs) })
    .from(identitySpans)
    .where(
      and(
        eq(identitySpans.heldOut, true),
        lt(identitySpans.startMs, to),
        gt(identitySpans.endMs, from),
      ),
    )
    .get()?.at;
  const audio = handle.db
    .select({ at: max(audioLabelSpans.updatedMs) })
    .from(audioLabelSpans)
    .where(
      and(
        eq(audioLabelSpans.heldOut, true),
        lt(audioLabelSpans.startMs, to),
        gt(audioLabelSpans.endMs, from),
      ),
    )
    .get()?.at;
  const values = [ids, audio].filter((v): v is number => typeof v === "number");
  return values.length === 0 ? null : Math.max(...values);
}

/** The prose names no dog the digest does not name (a dog hidden since it was made). */
export function namesOnlyVisibleDogs(
  text: string,
  built: BuiltDigest,
  allDogNames: ReadonlyMap<number, string>,
): boolean {
  const visible = new Set<string>();
  for (const d of built.digest.dogs) {
    const name = d.dogKey > 0 ? built.names.dogs.get(d.dogKey) : undefined;
    if (name !== undefined) visible.add(name.toLowerCase());
  }
  const lower = text.toLowerCase();
  for (const name of allDogNames.values()) {
    const n = name.trim().toLowerCase();
    if (n === "" || visible.has(n)) continue;
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(n)}($|[^\\p{L}\\p{N}])`, "u").test(lower)) {
      return false;
    }
  }
  return true;
}

export interface ProseDeps {
  handle: DbHandle;
  log: Logger;
  vlm: Pick<VlmService, "prose" | "vlmSettings">;
  /** Every dog name, archived ones too (the blindness check of stored prose). */
  allDogNames(): ReadonlyMap<number, string>;
}

/** Makes, stores and serves the prose of digests. */
export class DigestProseMaker {
  readonly #deps: ProseDeps;
  /** "<day>|<provider>" tried in this process (made or failed). */
  readonly #attempted = new Set<string>();
  readonly #inFlight = new Map<string, Promise<void>>();
  #stopped = new AbortController();

  constructor(deps: ProseDeps) {
    this.#deps = deps;
  }

  /** The stored prose to show with this digest, or null (off, none yet, or stale). */
  current(built: BuiltDigest): DigestProse | null {
    const provider = proseProvider(this.#deps.vlm.vlmSettings());
    if (provider === null) return null;
    const day = built.digest.day;
    const stored = readProse(this.#deps.handle, day, provider);
    if (stored === null) return null;
    if (this.#stale(day, stored, built)) return null;
    return stored;
  }

  #stale(day: DayKey, stored: DigestProse, built: BuiltDigest): boolean {
    const { startMs, endMs } = dayBounds(day, built.digest.timezone);
    const changed = lastHeldOutChangeMs(this.#deps.handle, startMs, endMs);
    if (changed !== null && changed >= stored.createdMs) return true;
    return !namesOnlyVisibleDogs(stored.text, built, this.#deps.allDogNames());
  }

  /**
   * Make the prose of this digest unless it is off, captions are off, it exists and is fresh, it
   * was tried already, or the day is past the keep window (`today`: the stats timezone's).
   * Never throws.
   */
  ensure(built: BuiltDigest, today: DayKey): Promise<void> {
    const settings = this.#deps.vlm.vlmSettings();
    if (!settings.digestProse || !captionsOn(settings) || settings.provider === "off") {
      return Promise.resolve();
    }
    const provider = settings.provider;
    const day = built.digest.day;
    const key = `${day}|${provider}`;
    const running = this.#inFlight.get(key);
    if (running !== undefined) return running;
    const stored = readProse(this.#deps.handle, day, provider);
    if (stored !== null) {
      if (!this.#stale(day, stored, built)) return Promise.resolve();
      // Made before a held-out change: drop it so a blind-safe one can be made once.
      deleteProse(this.#deps.handle, day, provider);
      this.#attempted.delete(key);
    }
    if (this.#attempted.has(key)) return Promise.resolve();
    if (day < addDays(today, -DIGEST_PROSE_KEEP_DAYS)) return Promise.resolve();
    this.#attempted.add(key);
    const run = this.#make(built, provider).finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, run);
    return run;
  }

  async #make(built: BuiltDigest, provider: CaptionProvider): Promise<void> {
    const { log } = this.#deps;
    const day = built.digest.day;
    try {
      const { facts, tokens } = withPlaceholders(built);
      const signal = AbortSignal.any([this.#stopped.signal, AbortSignal.timeout(PROSE_TIMEOUT_MS)]);
      const answer = await this.#deps.vlm.prose(proseInput(facts), signal);
      const text = acceptProse(answer.text, tokens);
      if (text === null) {
        log.info({ day, provider: answer.provider }, "digest prose rejected");
        return;
      }
      writeProse(this.#deps.handle, day, {
        text,
        provider: answer.provider,
        model: answer.model,
        // The build time, not the answer time: a held-out change during the call makes it stale.
        createdMs: built.nowMs,
      });
    } catch (err) {
      log.info(
        { day, provider, reason: err instanceof Error ? err.name : "error" },
        "digest prose not made",
      );
    }
  }

  /** Delete stored prose (and forget attempts) older than the keep window. */
  prune(today: DayKey): number {
    const before = addDays(today, -DIGEST_PROSE_KEEP_DAYS);
    for (const key of this.#attempted) {
      if ((key.split("|")[0] ?? "") < before) this.#attempted.delete(key);
    }
    return pruneProse(this.#deps.handle, before);
  }

  /** Abort calls in flight and wait for them. */
  async stop(): Promise<void> {
    this.#stopped.abort();
    await Promise.allSettled([...this.#inFlight.values()]);
    this.#stopped = new AbortController();
  }
}
