// Search params of the dog tagging queue (/dogs/tag): ?mode=guesses ("unknown" is the default).
export type TagMode = "unknown" | "guesses";

export interface TagSearch {
  mode?: "guesses";
}

export function parseTagSearch(search: Record<string, unknown>): TagSearch {
  return search["mode"] === "guesses" ? { mode: "guesses" } : {};
}
