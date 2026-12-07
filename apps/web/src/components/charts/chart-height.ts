import { useSyncExternalStore } from "react";

const PHONE_QUERY = "(max-width: 639px)";
/** Chart height on phones (docs/ui-design.md 7). */
export const PHONE_CHART_HEIGHT = 220;

function matches(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(PHONE_QUERY).matches;
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** True under 640px; false where matchMedia is missing (jsdom). */
export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribe, matches, () => false);
}

/** The height for a chart: 220 on phones, `wide` otherwise. */
export function useChartHeight(wide: number): number {
  return useIsPhone() ? PHONE_CHART_HEIGHT : wide;
}
