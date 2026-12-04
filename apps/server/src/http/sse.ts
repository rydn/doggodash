import { encodeServerEvent, eventRoutes, SSE_KEEPALIVE_MS } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import type { EventBus } from "./events.js";
import { registerRoute } from "./routes.js";

/** A client that cannot keep up (this much unsent data) is dropped; EventSource reconnects. */
export const SSE_MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * GET /api/events: Server-Sent Events from the EventBus (auth required, via the route contract),
 * a comment line every 25 s as keepalive. Open streams end when the server closes.
 */
export function registerEventStream(
  app: FastifyInstance,
  bus: EventBus,
  keepaliveMs = SSE_KEEPALIVE_MS,
): void {
  const open = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const close of [...open]) close();
  });

  registerRoute(app, eventRoutes.stream, (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    raw.write(": connected\n\n");

    let closed = false;
    const send = (text: string) => {
      if (closed) return;
      if (raw.writableLength > SSE_MAX_BUFFERED_BYTES) {
        request.log.warn("SSE client too slow; closing");
        close();
        return;
      }
      raw.write(text);
    };
    const unsubscribe = bus.subscribe((event) => send(encodeServerEvent(event)));
    const keepalive = setInterval(() => send(": keepalive\n\n"), keepaliveMs);
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      unsubscribe();
      open.delete(close);
      raw.end();
    };
    open.add(close);
    request.raw.on("close", close);
    raw.on("close", close);
    return reply;
  });
}
