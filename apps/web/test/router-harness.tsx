// A memory router around a page under test, so its router <Link>s render and navigate in place
// (SPA navigation: the page stays mounted, nothing reloads). Every path matches a splat route,
// and the page itself sits in the root route, so it survives a navigation.
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";

export interface RouterHarness {
  element: ReactNode;
  history: RouterHistory;
}

export function routerHarness(node: ReactNode, path = "/"): RouterHarness {
  const rootRoute = createRootRoute({ component: () => node });
  const any = createRoute({ getParentRoute: () => rootRoute, path: "$", component: () => null });
  const history = createMemoryHistory({ initialEntries: [path] });
  const router = createRouter({ routeTree: rootRoute.addChildren([any]), history });
  return { element: <RouterProvider router={router as never} />, history };
}
