import type { AuthState } from "@doggodash/shared/api";

export const LOGIN_PATH = "/login";
export const SETUP_PATH = "/setup";

/**
 * Where the auth state sends a path, or null to stay: setup first (until a user exists), then
 * login for everything else, and away from the auth pages once signed in.
 */
export function authRedirect(state: AuthState, pathname: string): string | null {
  if (state.setupRequired) return pathname === SETUP_PATH ? null : SETUP_PATH;
  if (!state.authenticated) return pathname === LOGIN_PATH ? null : LOGIN_PATH;
  if (pathname === LOGIN_PATH || pathname === SETUP_PATH) return "/";
  return null;
}
