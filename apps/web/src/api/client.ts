// fetch wrapper for the shared route contracts: fills the path with apiPath, sends the CSRF
// header and JSON body, checks the status and parses the response with the route's zod schema.
import {
  apiErrorSchema,
  apiPath,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  type RouteContract,
} from "@doggodash/shared/api";
import type { z } from "zod";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The parsed JSON body, when there was one (e.g. at-time 404 carries nextStartMs). */
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

type HttpRoute = RouteContract & { method: Exclude<RouteContract["method"], "WS"> };

export type ResponseOf<R extends RouteContract> = R extends { response: infer S extends z.ZodType }
  ? z.output<S>
  : undefined;

type BodyOf<R extends RouteContract> = R extends { body: infer S extends z.ZodType }
  ? { body: z.input<S> }
  : { body?: undefined };

export type RequestOptions<R extends RouteContract> = {
  params?: Readonly<Record<string, string | number>>;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  signal?: AbortSignal;
} & BodyOf<R>;

type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

/** Called on any 401 from a route that needs a session (the app sends the user to /login). */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  onUnauthorized = handler;
}

/** Call one route of the shared contracts. Rejects with ApiError on a non-2xx status. */
export async function apiRequest<R extends HttpRoute>(
  route: R,
  ...[options]: R extends { body: z.ZodType } ? [RequestOptions<R>] : [RequestOptions<R>?]
): Promise<ResponseOf<R>> {
  const opts = (options ?? {}) as RequestOptions<RouteContract> & { body?: unknown };
  const url = apiPath(route.path, opts.params, opts.query);
  const headers: Record<string, string> = { [CSRF_HEADER]: CSRF_HEADER_VALUE };
  const init: RequestInit = { method: route.method, headers, credentials: "same-origin" };
  if (opts.signal) init.signal = opts.signal;
  if (route.body) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(route.body.parse(opts.body));
  }

  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await readJson(res);
    const parsed = apiErrorSchema.safeParse(body);
    if (res.status === 401 && !route.public) onUnauthorized?.();
    throw new ApiError(
      res.status,
      parsed.success ? parsed.data.error.code : `http_${res.status}`,
      parsed.success ? parsed.data.error.message : res.statusText || `HTTP ${res.status}`,
      body,
    );
  }
  if (!route.response) return undefined as ResponseOf<R>;
  return route.response.parse(await res.json()) as ResponseOf<R>;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** A short human message for any error thrown by apiRequest or fetch. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong";
}
