import type { RouteContract } from "@doggodash/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifySchema } from "fastify";
import type { WebSocket } from "ws";
import type { z } from "zod";
import { sendError } from "./errors.js";

/** Route config every contract route carries; the auth hook reads `contract.public`. */
export interface ContractRouteConfig {
  contract?: RouteContract;
}

declare module "fastify" {
  interface FastifyContextConfig {
    contract?: RouteContract;
  }
}

type Out<S> = S extends z.ZodType ? z.output<S> : unknown;
type In<S> = S extends z.ZodType ? z.input<S> : unknown;

/** The request of a contract route: params, query and body already parsed by its schemas. */
export type ContractRequest<C extends RouteContract> = FastifyRequest<{
  Params: Out<C["params"]>;
  Querystring: Out<C["query"]>;
  Body: Out<C["body"]>;
}>;

/**
 * What a handler may return: the response body (validated and stripped by the response schema),
 * undefined for an empty body, or the reply itself after sending something else (a file, a
 * stream, an error) with `reply`.
 */
export type ContractResult<C extends RouteContract> =
  | (C["response"] extends z.ZodType ? In<C["response"]> : unknown)
  | FastifyReply
  | undefined;

export type ContractHandler<C extends RouteContract> = (
  request: ContractRequest<C>,
  reply: FastifyReply,
) => ContractResult<C> | Promise<ContractResult<C>>;

export type WsHandler<C extends RouteContract> = (
  socket: WebSocket,
  request: ContractRequest<C>,
) => void | Promise<void>;

function routeSchema(contract: RouteContract): FastifySchema {
  const schema: FastifySchema = {};
  if (contract.params) schema.params = contract.params;
  if (contract.query) schema.querystring = contract.query;
  if (contract.body) schema.body = contract.body;
  if (contract.response) schema.response = { [contract.status ?? 200]: contract.response };
  return schema;
}

/**
 * Register an HTTP route from its contract in @doggodash/shared/api, so method, path, schemas,
 * success status and auth requirement cannot drift from what the web app uses.
 */
export function registerRoute<C extends RouteContract>(
  app: FastifyInstance,
  contract: C,
  handler: ContractHandler<C>,
): void {
  if (contract.method === "WS") throw new Error(`${contract.path} is a WebSocket route`);
  app.route({
    method: contract.method,
    url: contract.path,
    schema: routeSchema(contract),
    config: { contract },
    handler: async (request, reply) => {
      reply.code(contract.status ?? 200);
      if (contract.contentType) reply.type(contract.contentType);
      const result = await handler(request as ContractRequest<C>, reply);
      if (result === reply || reply.sent) return reply;
      if (result === undefined) return reply.send();
      return result;
    },
  });
}

/** Register a WebSocket route (GET + upgrade) from its contract. Hooks (auth, Origin) run first. */
export function registerWsRoute<C extends RouteContract>(
  app: FastifyInstance,
  contract: C,
  handler: WsHandler<C>,
): void {
  if (contract.method !== "WS") throw new Error(`${contract.path} is not a WebSocket route`);
  app.route({
    method: "GET",
    url: contract.path,
    schema: routeSchema({ ...contract, method: "GET" }),
    config: { contract },
    websocket: true,
    handler: (socket, request) => handler(socket, request as unknown as ContractRequest<C>),
  });
}

/**
 * Placeholder for an area that has not been implemented yet: every route of the table answers
 * 501 (WebSocket routes close with 1011). Auth and validation still apply.
 */
export function registerNotImplemented(
  app: FastifyInstance,
  routes: Readonly<Record<string, RouteContract>>,
  area: string,
): void {
  for (const contract of Object.values(routes)) {
    if (contract.method === "WS") {
      registerWsRoute(app, contract, (socket) => socket.close(1011, `${area} not implemented`));
    } else {
      registerRoute(app, contract, (_request, reply) =>
        sendError(reply, 501, "not_implemented", `${area} is not implemented yet`),
      );
    }
  }
}
