import { type AuthUser, systemRoutes } from "@doggodash/shared";
import fastifyCookie from "@fastify/cookie";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
  LogController,
} from "fastify";
import { registerActivityRoutes } from "../activity/routes.js";
import { registerAnalyticsRoutes } from "../analytics/index.js";
import { registerAudioRoutes } from "../audio/routes.js";
import { registerAuthRoutes } from "../auth/index.js";
import { registerBehaviourRoutes } from "../behaviour/routes.js";
import { registerHealthRoutes } from "../health/index.js";
import { registerIdentityRoutes } from "../identity/routes.js";
import { registerLiveRoutes } from "../live/index.js";
import { registerNotifyRoutes } from "../notify/index.js";
import { registerPlaybackRoutes } from "../playback/index.js";
import { registerPtzRoutes } from "../ptz/index.js";
import { registerRetentionRoutes } from "../retention/index.js";
import type { Services } from "../services.js";
import { registerStatsRoutes, type StatsRoutesOptions } from "../stats/routes.js";
import { registerSummaryRoutes } from "../summaries/routes.js";
import { registerSystemRoutes } from "../system/index.js";
import { registerTalkbackRoutes } from "../talkback/index.js";
import { registerVlmRoutes } from "../vlm/index.js";
import { createClientAllowlist, trustLoopbackProxy } from "./allowlist.js";
import { apiScope, checkOrigin } from "./csrf.js";
import { errorHandler, sendError } from "./errors.js";
import { registerRoute } from "./routes.js";
import { registerEventStream } from "./sse.js";
import { DEFAULT_WEB_ROOT, registerStatic } from "./static.js";
import { zodSerializerCompiler, zodValidatorCompiler } from "./zod.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The session user, set by the auth hook on non-public /api routes; null elsewhere. */
    user: AuthUser | null;
  }
}

export interface HttpOptions {
  /** Built web app to serve at / (default apps/web/dist; null: none). */
  webRoot?: string | null;
  /** Global per-IP request budget per minute (default 600). */
  rateLimitPerMinute?: number;
  /** WebSocket upgrades per client per minute (default 30, design-4). */
  wsUpgradesPerMinute?: number;
  /** Stats route seams (tests replace the heatmap still cutter). */
  stats?: StatsRoutesOptions;
}

/** Fixed one-minute windows per key; take() is false once `max` was used in this window. */
export function createUpgradeLimiter(max: number, now: () => number, windowMs = 60_000) {
  const windows = new Map<string, { startMs: number; count: number }>();
  return {
    take(key: string): boolean {
      const t = now();
      if (windows.size > 1000) {
        for (const [k, w] of windows) if (t - w.startMs >= windowMs) windows.delete(k);
      }
      let w = windows.get(key);
      if (!w || t - w.startMs >= windowMs) {
        w = { startMs: t, count: 0 };
        windows.set(key, w);
      }
      w.count++;
      return w.count <= max;
    },
  };
}

/**
 * True when a request needs no session: non-/api paths, and contract routes marked public when
 * requested by their canonical path. Decided from the matched route and the normalised path (the
 * router decodes /%61pi/... to /api/...), so no spelling of a protected route skips auth.
 */
export function isPublicRequest(request: FastifyRequest): boolean {
  const scope = apiScope(request);
  if (!scope.api) return true;
  return scope.routed && request.routeOptions.config?.contract?.public === true;
}

export const CONTENT_SECURITY_POLICY = {
  defaultSrc: ["'self'"],
  baseUri: ["'self'"],
  connectSrc: ["'self'"],
  fontSrc: ["'self'"],
  formAction: ["'self'"],
  frameAncestors: ["'none'"],
  imgSrc: ["'self'", "blob:", "data:"],
  mediaSrc: ["'self'", "blob:"],
  objectSrc: ["'none'"],
  scriptSrc: ["'self'"],
  styleSrc: ["'self'"],
  workerSrc: ["blob:"],
};

/**
 * The Fastify instance with the whole HTTP platform (design-4): client allowlist, Origin and
 * X-DoggoDash checks, requireAuth for every non-public /api route, zod validation, one error
 * shape, helmet, rate limit, cookies, WebSockets, SSE, static web app; then every area's routes.
 */
export async function buildHttpServer(
  services: Services,
  options: HttpOptions = {},
): Promise<FastifyInstance> {
  const { config } = services;
  const app: FastifyInstance = Fastify({
    loggerInstance: services.log.child({ area: "http" }) as FastifyBaseLogger,
    trustProxy: config.http.trust_proxy_loopback ? trustLoopbackProxy : false,
    bodyLimit: 64 * 1024,
    forceCloseConnections: "idle",
    return503OnClosing: true,
    // Per-request lines would be mostly segment Range requests: off; 5xx are logged below.
    logController: new LogController({ disableRequestLogging: true }),
  });

  app.setValidatorCompiler(zodValidatorCompiler);
  app.setSerializerCompiler(zodSerializerCompiler);
  app.setErrorHandler(errorHandler);
  app.decorateRequest("user", null);

  // @fastify/websocket first: its onRequest hook marks upgrade requests and its onResponse hook
  // destroys the socket of an upgrade that a hook below answered (401/403/429). Registered after
  // those hooks, a refused upgrade kept its socket open and app.close() hung.
  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

  // 1. Only loopback / LAN / Tailscale clients (request.ip is the socket address, or the
  //    forwarded client when a proxy on this host forwarded it).
  const allowed = createClientAllowlist(config.http.allowed_clients);
  app.addHook("onRequest", async (request, reply) => {
    if (!allowed(request.ip)) {
      reply.code(403).send();
      return reply;
    }
  });
  // 2. WebSocket upgrades: 30 per client per minute, refused or not.
  const upgrades = createUpgradeLimiter(options.wsUpgradesPerMinute ?? 30, () =>
    services.clock.now(),
  );
  app.addHook("onRequest", async (request, reply) => {
    if (request.ws && !upgrades.take(request.ip)) {
      return sendError(reply, 429, "rate_limited", "too many WebSocket upgrades");
    }
  });
  // 3. Cross-site request checks (Origin, X-DoggoDash).
  app.addHook("onRequest", async (request, reply) => {
    const check = checkOrigin(request, config.http.public_origins);
    if (!check.ok) return sendError(reply, 403, check.code, check.message);
  });
  // 4. requireAuth: every /api route needs a session unless its contract is public. Unknown /api
  //    paths too (default deny); WebSocket upgrades run this before the upgrade. "/api" is judged
  //    by the matched route and the normalised path, never the raw URL (see apiScope).
  app.addHook("onRequest", async (request, reply) => {
    if (isPublicRequest(request)) return;
    const user = await services.auth.authenticate(request);
    if (!user) return sendError(reply, 401, "unauthorized", "authentication required");
    // An /api request that matched no /api route, or matched one under another spelling
    // (/%61pi/..., /API/..., //api/..., or the static wildcard), never reaches a handler.
    if (!apiScope(request).routed) return sendError(reply, 404, "not_found", "not found");
    request.user = user;
  });
  app.addHook("onResponse", async (request, reply) => {
    if (reply.statusCode >= 500) {
      request.log.warn({ method: request.method, status: reply.statusCode }, "request failed");
    }
  });

  await app.register(fastifyCookie);
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: { useDefaults: false, directives: CONTENT_SECURITY_POLICY },
    // Plain http on the LAN is normal here: never upgrade or pin HTTPS from this server.
    strictTransportSecurity: false,
  });
  await app.register(fastifyRateLimit, {
    global: true,
    max: options.rateLimitPerMinute ?? 600,
    timeWindow: 60_000,
    keyGenerator: (request) => request.ip,
    errorResponseBuilder: () => ({
      statusCode: 429,
      code: "rate_limited",
      message: "too many requests",
    }),
  });
  await registerStatic(
    app,
    options.webRoot === undefined ? DEFAULT_WEB_ROOT : options.webRoot,
    services.paths.dataDir,
  );

  registerRoute(app, systemRoutes.health, () => ({ ok: true as const }));
  registerEventStream(app, services.events);

  registerAuthRoutes(app, services);
  registerSystemRoutes(app, services);
  registerNotifyRoutes(app, services);
  registerHealthRoutes(app, services);
  registerLiveRoutes(app, services);
  registerTalkbackRoutes(app, services);
  registerPlaybackRoutes(app, services);
  registerPtzRoutes(app, services);
  registerRetentionRoutes(app, services);
  registerAnalyticsRoutes(app, services);
  registerAudioRoutes(app, services);
  registerIdentityRoutes(app, services);
  registerActivityRoutes(app, services);
  registerBehaviourRoutes(app, services);
  registerStatsRoutes(app, services, options.stats);
  registerVlmRoutes(app, services);
  registerSummaryRoutes(app, services);

  return app;
}
