import { CSRF_HEADER, CSRF_HEADER_VALUE } from "@doggodash/shared";
import type { FastifyRequest } from "fastify";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** "/api" itself or anything below it (also "/api;x" and "/api?x", which routers may cut). */
const API_PREFIX = /^\/api(?:[/;?#]|$)/i;
const MAX_DECODE_PASSES = 4;

function decodeOnce(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // Malformed escapes elsewhere in the path: still decode every well-formed byte.
    return path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

/**
 * The path of `url` as any router, proxy or file server might resolve it: percent-decoded until
 * stable (double encoding), backslashes as slashes, lower-cased, duplicate slashes collapsed and
 * dot segments resolved, no trailing slash. Only for classifying requests, never for routing.
 */
export function normalizePath(url: string): string {
  let path = url.split(/[?#]/, 1)[0] ?? "";
  for (let i = 0; i < MAX_DECODE_PASSES && path.includes("%"); i++) {
    const next = decodeOnce(path);
    if (next === path) break;
    path = next;
  }
  const segments: string[] = [];
  for (const segment of path.replace(/\\/g, "/").toLowerCase().split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/** True when `url` is, or could be resolved by someone to, /api or a path below it. */
export function isApiPath(url: string): boolean {
  return API_PREFIX.test(normalizePath(url));
}

/** True for the one spelling the web app sends: no escapes, no empty or dot segments. */
export function isCanonicalPath(url: string): boolean {
  const path = url.split("?", 1)[0] ?? "";
  return (
    path.startsWith("/") &&
    !/[%\\;#]/.test(path) &&
    !path
      .split("/")
      .slice(1)
      .some((s) => s === "" || s === "." || s === "..")
  );
}

export interface ApiScope {
  /** The request is for /api: by the route it matched, or by its normalised path. */
  api: boolean;
  /** It matched a registered /api route under that route's canonical spelling. */
  routed: boolean;
}

/**
 * Classify a request from the route the router MATCHED (it percent-decodes the path) and from
 * the normalised path, never from the raw URL alone: /%61pi/cameras is routed to /api/cameras.
 */
export function apiScope(request: FastifyRequest): ApiScope {
  const routeUrl = request.routeOptions?.url;
  const routeIsApi = typeof routeUrl === "string" && API_PREFIX.test(routeUrl);
  const api = routeIsApi || isApiPath(request.url);
  return { api, routed: routeIsApi && isCanonicalPath(request.url) };
}

export function isWebSocketUpgrade(request: FastifyRequest): boolean {
  return (request.headers.upgrade ?? "").toLowerCase() === "websocket";
}

/** The request's own origin (protocol and Host, via a trusted proxy if any) plus public_origins. */
export function allowedOrigins(
  request: FastifyRequest,
  publicOrigins: readonly string[],
): Set<string> {
  return new Set([`${request.protocol}://${request.host}`, ...publicOrigins]);
}

export type OriginCheck = { ok: true } | { ok: false; code: string; message: string };

/**
 * Cross-site request checks for /api (any spelling, see apiScope):
 * - WebSocket upgrades must carry an allowed Origin (cross-site WebSocket hijacking);
 * - every non-GET request must carry `X-DoggoDash: 1` (a custom header forces a CORS preflight,
 *   which is never answered) and, when present, an allowed Origin.
 * GETs are side-effect free and need only the session cookie (video Range, hls.js, EventSource).
 */
export function checkOrigin(
  request: FastifyRequest,
  publicOrigins: readonly string[],
): OriginCheck {
  if (!apiScope(request).api) return { ok: true };
  const origin = request.headers.origin;
  if (isWebSocketUpgrade(request)) {
    if (!origin || !allowedOrigins(request, publicOrigins).has(origin)) {
      return { ok: false, code: "bad_origin", message: "origin not allowed" };
    }
    return { ok: true };
  }
  if (SAFE_METHODS.has(request.method)) return { ok: true };
  if (request.headers[CSRF_HEADER.toLowerCase()] !== CSRF_HEADER_VALUE) {
    return { ok: false, code: "csrf", message: `missing ${CSRF_HEADER} header` };
  }
  if (origin !== undefined && !allowedOrigins(request, publicOrigins).has(origin)) {
    return { ok: false, code: "bad_origin", message: "origin not allowed" };
  }
  return { ok: true };
}
