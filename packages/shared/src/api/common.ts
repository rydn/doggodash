// Building blocks shared by every API area. Everything under src/api is browser safe: it imports
// zod only (no node: modules), so the web app can parse responses with the same schemas.
import { z } from "zod";

/** Camera ids are the slugs of config/cameras.local.yaml (same rule as cameraSchema.id). */
export const CAMERA_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const cameraIdSchema = z.string().regex(CAMERA_ID_PATTERN, "must be a camera id");

/** UTC epoch milliseconds (also used for durations in ms). */
export const msSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Non-negative integer count (bytes, restarts, attempts). */
export const countSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Database row id. */
export const dbIdSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const streamKindSchema = z.enum(["main", "sub"]);

/** A UTC calendar day, YYYY-MM-DD (recordings are laid out in UTC days). */
export const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");

const INTEGER_TEXT = /^-?\d{1,16}$/;

/**
 * Query strings and path params arrive as text: accept an integer string (or a number) and
 * validate it with `schema`. Anything else is passed through unchanged and fails `schema`.
 */
export function fromText<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === "string" && INTEGER_TEXT.test(value) ? Number(value) : value),
    schema,
  );
}

export const queryMsSchema = fromText(msSchema);

/** `{ error: { code, message } }`, the body of every non-2xx JSON response. */
export const apiErrorSchema = z.object({
  error: z.object({ code: z.string().min(1), message: z.string() }),
});

/** Path params of every per-camera route. */
export const cameraParamsSchema = z.object({ cameraId: cameraIdSchema });

/**
 * `?from&to` (UTC ms) with `to` after `from` and a maximum span. Unknown query keys are stripped,
 * not rejected, so cache busters do not break requests.
 */
export function timeRangeQuerySchema(maxSpanMs: number) {
  return z.object({ from: queryMsSchema, to: queryMsSchema }).superRefine((q, ctx) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > maxSpanMs) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `range must be at most ${maxSpanMs / 60_000} minutes`,
      });
    }
  });
}

/** `?before&limit` paging, newest first: `before` is an exclusive row id cursor. */
export function pageQuerySchema(defaultLimit: number, maxLimit: number) {
  return z.object({
    before: fromText(dbIdSchema).optional(),
    limit: fromText(z.number().int().min(1).max(maxLimit)).default(defaultLimit),
  });
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * One API route. `path` uses Fastify syntax (`:param`); `params`, `query` and `body` validate
 * the request and `response` the JSON body of the success `status` (default 200). Routes that
 * answer with something other than JSON give `contentType` instead. `method: "WS"` is a
 * WebSocket upgrade (a GET). `public: true` routes skip requireAuth; everything else needs a
 * session.
 */
export interface RouteContract {
  readonly method: HttpMethod | "WS";
  readonly path: `/api/${string}`;
  readonly public?: boolean;
  readonly params?: z.ZodType;
  readonly query?: z.ZodType;
  readonly body?: z.ZodType;
  readonly response?: z.ZodType;
  readonly status?: number;
  readonly contentType?: string;
}

/** Identity helper that keeps the literal types of a route table. */
export function defineRoutes<const T extends Record<string, RouteContract>>(routes: T): T {
  return routes;
}

/**
 * Fill a route path (`/api/cameras/:cameraId`) with URL-encoded params and append a query
 * string (undefined values are skipped). Throws when a path param is missing.
 */
export function apiPath(
  path: string,
  params: Readonly<Record<string, string | number>> = {},
  query: Readonly<Record<string, string | number | boolean | undefined>> = {},
): string {
  const filled = path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`missing path parameter ${name}`);
    return encodeURIComponent(String(value));
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.append(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${filled}?${qs}` : filled;
}

/** Execution providers a daemon model can run on (none: no usable model). */
export const EXECUTION_PROVIDERS = ["coreml", "cuda", "cpu", "none"] as const;

/** Where a model loaded once runs, and why not on the configured accelerated provider. */
export const modelEpSchema = z.object({
  active: z.enum(EXECUTION_PROVIDERS),
  error: z.string().nullable(),
});
