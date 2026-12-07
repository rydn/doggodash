// Every destination of the app in one pure list (docs/ui-design.md section 2): the bottom tab
// bar on phones shows the `tab` items, the More sheet the `more` items, and the side navigation
// on desktop shows all of them grouped.
import type { IconName } from "../ui/icons.js";

export type NavGroup = "Overview" | "Dogs" | "Barks" | "System";

export type NavPath =
  | "/"
  | "/live"
  | "/events"
  | "/stats"
  | "/digest"
  | "/dogs/tag"
  | "/dogs"
  | "/identity/label"
  | "/identity/review"
  | "/behaviour"
  | "/behaviour/review"
  | "/barks"
  | "/barks/review"
  | "/audio/label"
  | "/storage"
  | "/health"
  | "/settings";

/** The work-queue badge a destination carries (section 4/5 queue sizes). */
export type NavBadge = "dogs" | "barks";

export interface NavItem {
  to: NavPath;
  label: string;
  icon: IconName;
  group: NavGroup;
  /** In the phone bottom tab bar. */
  tab?: boolean;
  /** In the phone More sheet. */
  more?: boolean;
  badge?: NavBadge;
}

export const NAV_GROUPS: readonly NavGroup[] = ["Overview", "Dogs", "Barks", "System"];

export const NAV_ITEMS: readonly NavItem[] = [
  { to: "/", label: "Home", icon: "home", group: "Overview", tab: true },
  { to: "/live", label: "Live", icon: "video", group: "Overview", tab: true },
  { to: "/events", label: "Events", icon: "list", group: "Overview", tab: true },
  { to: "/stats", label: "Stats", icon: "stats", group: "Overview", more: true },
  { to: "/digest", label: "Daily digest", icon: "list", group: "Overview", more: true },
  { to: "/dogs/tag", label: "Tag dogs", icon: "tag", group: "Dogs" },
  { to: "/dogs", label: "Dogs", icon: "paw", group: "Dogs", tab: true, badge: "dogs" },
  { to: "/identity/label", label: "Label crops", icon: "camera", group: "Dogs", more: true },
  { to: "/identity/review", label: "Review & evaluate", icon: "check", group: "Dogs", more: true },
  { to: "/behaviour", label: "Behaviour", icon: "paw", group: "Dogs", more: true },
  { to: "/behaviour/review", label: "Review behaviour", icon: "check", group: "Dogs" },
  { to: "/barks", label: "Barks", icon: "wave", group: "Barks", tab: true, badge: "barks" },
  { to: "/barks/review", label: "Review barks", icon: "check", group: "Barks" },
  { to: "/audio/label", label: "Label an hour", icon: "clock", group: "Barks", more: true },
  { to: "/storage", label: "Storage", icon: "storage", group: "System", more: true },
  { to: "/health", label: "Health", icon: "health", group: "System", more: true },
  { to: "/settings", label: "Settings", icon: "settings", group: "System", more: true },
];

export const tabItems = (): NavItem[] => NAV_ITEMS.filter((item) => item.tab);
export const moreItems = (): NavItem[] => NAV_ITEMS.filter((item) => item.more);

/** Side navigation: the items of each group, in group order. */
export function groupedItems(): { group: NavGroup; items: NavItem[] }[] {
  return NAV_GROUPS.map((group) => ({
    group,
    items: NAV_ITEMS.filter((item) => item.group === group),
  }));
}

const isUnder = (pathname: string, to: string) =>
  to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`);

/** The destination a path belongs to: the longest matching item path (/dogs/tag over /dogs). */
export function activeItem(pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  for (const item of NAV_ITEMS) {
    if (isUnder(pathname, item.to) && (!best || item.to.length > best.to.length)) best = item;
  }
  return best;
}

/** The app bar title of a path. */
export function pageTitle(pathname: string): string {
  if (pathname.startsWith("/camera/")) return "Camera";
  if (pathname.startsWith("/timeline/")) return "Timeline";
  return activeItem(pathname)?.label ?? "DoggoDash";
}

/** Number of queue items the badge counts at most (the first queue page). */
export const QUEUE_BADGE_LIMIT = 20;

/** Badge text of a work queue: hidden (null) when empty, "20+" when the first page is full. */
export function queueBadge(count: number, hasMore: boolean): string | null {
  if (hasMore || count >= QUEUE_BADGE_LIMIT) return `${QUEUE_BADGE_LIMIT}+`;
  return count > 0 ? String(count) : null;
}
