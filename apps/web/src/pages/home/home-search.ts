// Search params of the home page (/): the live feed filter, kept in ?feed= ("all" is omitted).
export const FEED_FILTERS = ["all", "dogs", "people", "animals", "barks", "alerts"] as const;
export type FeedFilter = (typeof FEED_FILTERS)[number];

export interface HomeSearch {
  feed?: Exclude<FeedFilter, "all">;
}

export function parseHomeSearch(search: Record<string, unknown>): HomeSearch {
  const feed = search["feed"];
  return typeof feed === "string" &&
    feed !== "all" &&
    (FEED_FILTERS as readonly string[]).includes(feed)
    ? { feed: feed as Exclude<FeedFilter, "all"> }
    : {};
}
