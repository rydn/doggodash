import type { RouteContract } from "@doggodash/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { sendError } from "../http/errors.js";

/** Query keys that would let a client name its own go2rtc source (or destination). */
const FORBIDDEN_QUERY_KEYS = ["src", "dst"];

/**
 * Like http/routes.ts registerWsRoute, plus a check that runs BEFORE the upgrade, so a refusal is
 * a plain HTTP error (404 unknown camera, 409 busy, 400 client-supplied src) instead of an opened
 * and immediately closed socket. Auth, Origin and param validation run before it.
 */
export function registerGuardedWsRoute<C extends RouteContract>(
  app: FastifyInstance,
  contract: C,
  guard: (request: FastifyRequest, reply: FastifyReply) => FastifyReply | undefined,
  handler: (socket: WebSocket, request: FastifyRequest) => void,
): void {
  if (contract.method !== "WS") throw new Error(`${contract.path} is not a WebSocket route`);
  app.route({
    method: "GET",
    url: contract.path,
    schema: contract.params ? { params: contract.params } : {},
    config: { contract },
    websocket: true,
    preHandler: async (request, reply) => {
      const query = (request.query ?? {}) as Record<string, unknown>;
      if (FORBIDDEN_QUERY_KEYS.some((key) => key in query)) {
        return sendError(reply, 400, "invalid_request", "the stream source is not selectable");
      }
      return guard(request, reply);
    },
    handler: (socket: WebSocket, request: FastifyRequest) => handler(socket, request),
  });
}
