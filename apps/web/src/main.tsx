import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ApiError, setUnauthorizedHandler } from "./api/client.js";
import { queryKeys } from "./api/keys.js";
import { createAppRouter } from "./router.js";
import "./styles/global.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // A 4xx will not get better by retrying; network blips and 5xx may.
      retry: (failures, error) =>
        !(error instanceof ApiError && error.status >= 400 && error.status < 500) && failures < 2,
    },
  },
});

const router = createAppRouter(queryClient);

// Session expired or revoked: drop the cached auth state and go to the login page.
setUnauthorizedHandler(() => {
  queryClient.removeQueries({ queryKey: queryKeys.auth.state() });
  if (router.state.location.pathname !== "/login") void router.navigate({ to: "/login" });
});

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
