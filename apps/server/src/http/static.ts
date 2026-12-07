import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isApiPath } from "./csrf.js";
import { sendError } from "./errors.js";

/** apps/web/dist (same depth from src/http and dist/http). */
export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../../web/dist", import.meta.url));

/**
 * Serve the built web app at / with an SPA fallback to index.html for non-/api GETs, when
 * `webRoot` holds a build. Without one (dev: Vite serves the app) @fastify/static is still
 * registered with serve:false so reply.sendFile(path, root) exists for playback. Unknown /api
 * paths answer a JSON 404.
 */
export async function registerStatic(
  app: FastifyInstance,
  webRoot: string | null,
  fallbackRoot: string,
): Promise<void> {
  const index = webRoot ? join(webRoot, "index.html") : null;
  const hasBuild = webRoot !== null && index !== null && existsSync(index);
  if (hasBuild) {
    await app.register(fastifyStatic, { root: webRoot, prefix: "/", wildcard: true, index: false });
    // With index:false the wildcard answers "/" (the directory) with 403 before the fallback
    // below runs, so the root page gets its own route.
    app.get("/", (_request: FastifyRequest, reply: FastifyReply) =>
      reply
        .header("cache-control", "no-cache")
        .sendFile("index.html", webRoot, { cacheControl: false }),
    );
  } else {
    await app.register(fastifyStatic, { root: fallbackRoot, serve: false });
  }

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    const wantsPage =
      hasBuild &&
      (request.method === "GET" || request.method === "HEAD") &&
      !isApiPath(request.url) &&
      (request.headers.accept ?? "").includes("text/html");
    if (wantsPage && webRoot) {
      return reply
        .header("cache-control", "no-cache")
        .sendFile("index.html", webRoot, { cacheControl: false });
    }
    return sendError(reply, 404, "not_found", "not found");
  });
}
