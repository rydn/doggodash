// Code-based TanStack Router routes. The root route gates every page on the auth state; the
// "app" layout route wraps the signed-in pages in the shell.
import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { authRedirect } from "./api/auth-gate.js";
import { errorMessage } from "./api/client.js";
import { authStateQuery } from "./api/queries.js";
import { Shell } from "./components/Shell.js";
import { AudioLabelPage } from "./pages/audio-label/index.js";
import { type LabelSearch, parseLabelSearch } from "./pages/audio-label/label-math.js";
import { LoginPage } from "./pages/auth/LoginPage.js";
import { SetupPage } from "./pages/auth/SetupPage.js";
import { BarkQueuePage, BarksPage } from "./pages/barks/index.js";
import { BehaviourPage, BehaviourQueuePage } from "./pages/behaviour/index.js";
import { CameraPage } from "./pages/camera/CameraPage.js";
import { parseDigestDay } from "./pages/digest/digest-math.js";
import { DogsPage } from "./pages/dogs/index.js";
import { type EventsSearch, parseEventsSearch } from "./pages/events/filters.js";
import { EventsPage } from "./pages/events/index.js";
import { HealthPage } from "./pages/health/index.js";
import { type HomeSearch, parseHomeSearch } from "./pages/home/home-search.js";
import { HomePage } from "./pages/home/index.js";
import { IdentityLabelPage } from "./pages/identity-label/index.js";
import { IdentityReviewPage } from "./pages/identity-review/index.js";
import { LivePage } from "./pages/live/LivePage.js";
import { SettingsPage } from "./pages/settings/index.js";
import { parseStatsSearch, type StatsSearch } from "./pages/stats/stats-search.js";
import { StoragePage } from "./pages/storage/index.js";
import { TagQueuePage } from "./pages/tag/index.js";
import { parseTagSearch, type TagSearch } from "./pages/tag/tag-search.js";
import { TimelinePage } from "./pages/timeline/index.js";

export interface RouterContext {
  queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  beforeLoad: async ({ context, location }) => {
    const state = await context.queryClient.ensureQueryData(authStateQuery());
    const to = authRedirect(state, location.pathname);
    if (to) throw redirect({ to });
  },
  component: Outlet,
  errorComponent: ({ error }) => (
    <main className="page-message" role="alert">
      <h1>DoggoDash is not reachable</h1>
      <p>{errorMessage(error)}</p>
      <button type="button" onClick={() => window.location.reload()}>
        Retry
      </button>
    </main>
  ),
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  component: LoginPage,
});

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  component: SetupPage,
});

const appRoute = createRoute({ getParentRoute: () => rootRoute, id: "app", component: Shell });

export const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): HomeSearch => parseHomeSearch(search),
  component: function HomeRouteComponent() {
    const search = homeRoute.useSearch();
    const navigate = homeRoute.useNavigate();
    return (
      <HomePage
        search={search}
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
      />
    );
  },
});

const liveRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/live",
  component: LivePage,
});

export const cameraRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/camera/$cameraId",
  component: function CameraRouteComponent() {
    const { cameraId } = cameraRoute.useParams();
    return <CameraPage cameraId={cameraId} />;
  },
});

export const timelineRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/timeline/$cameraId",
  validateSearch: (search: Record<string, unknown>): { t?: number } => {
    const t = Number(search["t"]);
    return Number.isSafeInteger(t) && t > 0 ? { t } : {};
  },
  component: function TimelineRouteComponent() {
    const { cameraId } = timelineRoute.useParams();
    const { t } = timelineRoute.useSearch();
    return <TimelinePage cameraId={cameraId} t={t} />;
  },
});

export const eventsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/events",
  validateSearch: (search: Record<string, unknown>): EventsSearch => parseEventsSearch(search),
  component: function EventsRouteComponent() {
    const search = eventsRoute.useSearch();
    const navigate = eventsRoute.useNavigate();
    return (
      <EventsPage
        search={search}
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
      />
    );
  },
});

export const audioLabelRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/audio/label",
  validateSearch: (search: Record<string, unknown>): LabelSearch => parseLabelSearch(search),
  component: function AudioLabelRouteComponent() {
    const search = audioLabelRoute.useSearch();
    const navigate = audioLabelRoute.useNavigate();
    return (
      <AudioLabelPage
        search={search}
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
      />
    );
  },
});

// The statistics page carries ECharts and uPlot (~250 kB gzip): its own chunk, loaded on first
// visit. Only the search parser (stats-search.ts, no chart code) is in the main bundle.
const StatsPage = lazy(() => import("./pages/stats/index.js"));

export const statsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/stats",
  validateSearch: (search: Record<string, unknown>): StatsSearch => parseStatsSearch(search),
  component: function StatsRouteComponent() {
    const search = statsRoute.useSearch();
    const navigate = statsRoute.useNavigate();
    return (
      <Suspense fallback={<p className="page-message">Loading statistics…</p>}>
        <StatsPage
          search={search}
          onSearchChange={(next) => void navigate({ search: next, replace: true })}
        />
      </Suspense>
    );
  },
});

// The daily digest page: its own chunk, loaded on first visit (the Home cards only need the
// eager digest-math.ts and queries.ts).
const DigestPage = lazy(() => import("./pages/digest/index.js"));

const digestFallback = <p className="page-message">Loading the digest…</p>;

/** /digest: today in the stats timezone. */
const digestTodayRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/digest",
  component: function DigestTodayRouteComponent() {
    return (
      <Suspense fallback={digestFallback}>
        <DigestPage day={undefined} />
      </Suspense>
    );
  },
});

export const digestRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/digest/$day",
  component: function DigestRouteComponent() {
    const { day } = digestRoute.useParams();
    return (
      <Suspense fallback={digestFallback}>
        <DigestPage day={parseDigestDay(day)} />
      </Suspense>
    );
  },
});

const dogsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/dogs",
  component: DogsPage,
});

export const tagRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/dogs/tag",
  validateSearch: (search: Record<string, unknown>): TagSearch => parseTagSearch(search),
  component: function TagRouteComponent() {
    const search = tagRoute.useSearch();
    const navigate = tagRoute.useNavigate();
    return (
      <TagQueuePage
        search={search}
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
      />
    );
  },
});

const barksRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/barks",
  component: BarksPage,
});

const barkReviewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/barks/review",
  component: BarkQueuePage,
});

const behaviourRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/behaviour",
  component: BehaviourPage,
});

const behaviourReviewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/behaviour/review",
  component: BehaviourQueuePage,
});

const identityLabelRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/identity/label",
  component: IdentityLabelPage,
});

const identityReviewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/identity/review",
  component: IdentityReviewPage,
});

const storageRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/storage",
  component: StoragePage,
});

const healthRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/health",
  component: HealthPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  component: SettingsPage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  setupRoute,
  appRoute.addChildren([
    homeRoute,
    liveRoute,
    cameraRoute,
    timelineRoute,
    eventsRoute,
    audioLabelRoute,
    statsRoute,
    digestTodayRoute,
    digestRoute,
    dogsRoute,
    tagRoute,
    barksRoute,
    barkReviewRoute,
    behaviourRoute,
    behaviourReviewRoute,
    identityLabelRoute,
    identityReviewRoute,
    storageRoute,
    healthRoute,
    settingsRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultNotFoundComponent: () => (
      <main className="page-message">
        <h1>Not found</h1>
        <Link to="/">Back to home</Link>
      </main>
    ),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
