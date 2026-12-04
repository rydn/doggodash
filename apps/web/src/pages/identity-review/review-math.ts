// Pure helpers of the review page and the identity block: keyboard mapping, names and colours,
// percent formatting, the "last 7 days" span. No DOM.
import type {
  Dog,
  EffectiveIdentityStatus,
  IdentityCorrection,
  TrackCorrectionRequest,
} from "@doggodash/shared/api";

/** Colour of the identities that are not one of the user's dogs. */
export const NEUTRAL_COLOR = "#8a94a6";

/** Active dogs in sortOrder: digit keys 1..9 pick them in this order. */
export function keyDogs(dogs: readonly Dog[]): Dog[] {
  return dogs.filter((d) => !d.archived).sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
}

export type ReviewKeyAction =
  | { kind: "move"; delta: 1 | -1 }
  | { kind: "truth"; correction: TrackCorrectionRequest }
  | { kind: "clear" }
  | { kind: "skip" };

/**
 * What a key does on the review list: j/k move rows, 1..9 dog by sortOrder, 0 not our dog,
 * m mixed, x not a dog, u skip (stays unlabelled), Backspace clears. null: not ours.
 */
export function reviewKeyAction(key: string, dogs: readonly Dog[]): ReviewKeyAction | null {
  if (key === "j") return { kind: "move", delta: 1 };
  if (key === "k") return { kind: "move", delta: -1 };
  if (key === "0") return { kind: "truth", correction: { kind: "not_ours" } };
  if (key === "m") return { kind: "truth", correction: { kind: "mixed" } };
  if (key === "x") return { kind: "truth", correction: { kind: "not_a_dog" } };
  if (key === "u") return { kind: "skip" };
  if (key === "Backspace") return { kind: "clear" };
  if (/^[1-9]$/.test(key)) {
    const dog = keyDogs(dogs)[Number(key) - 1];
    return dog ? { kind: "truth", correction: { kind: "dog", dogId: dog.id } } : null;
  }
  return null;
}

export function clampIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(length - 1, Math.max(0, index + delta));
}

export interface IdentityLook {
  text: string;
  color: string;
}

const STATUS_TEXT: Readonly<Record<Exclude<EffectiveIdentityStatus, "dog">, string>> = {
  pending: "Pending",
  not_ours: "Not our dog",
  unknown: "Unknown",
  mixed: "Mixed",
  not_a_dog: "Not a dog",
};

/** The chip text and colour of an identity; names and colours come from the dogs list only. */
export function identityLook(
  status: EffectiveIdentityStatus,
  dogId: number | null,
  dogs: readonly Dog[],
): IdentityLook {
  if (status === "dog") {
    const dog = dogs.find((d) => d.id === dogId);
    return { text: dog?.name ?? `Dog #${dogId ?? "?"}`, color: dog?.color ?? NEUTRAL_COLOR };
  }
  return { text: STATUS_TEXT[status], color: NEUTRAL_COLOR };
}

/** The same for a correction (truth) of a review row. */
export function truthLook(
  truth: { kind: IdentityCorrection; dogId: number | null },
  dogs: readonly Dog[],
): IdentityLook {
  return identityLook(truth.kind, truth.dogId, dogs);
}

/** "92.5 %", or a dash for null. */
export function formatPct(value: number | null, digits = 1): string {
  return value === null ? "–" : `${(value * 100).toFixed(digits).replace(/\.0$/, "")} %`;
}

const DAY_MS = 86_400_000;

/** The span of the last `days` days ending now. */
export function lastDaysSpan(now: number, days: number): { startMs: number; endMs: number } {
  return { startMs: now - days * DAY_MS, endMs: now };
}

/** The value of a datetime-local input for a timestamp (local time). */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The timestamp of a datetime-local value, or null when it is empty or invalid. */
export function fromLocalInput(value: string): number | null {
  if (value === "") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}
