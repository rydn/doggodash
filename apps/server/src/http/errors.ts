import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

/** Throw from a handler to answer `{ error: { code, message } }` with this status. */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ErrorBody {
  error: { code: string; message: string };
}

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

/** Send `{ error: { code, message } }`. Returns the reply (return it from async handlers). */
export function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(statusCode).type("application/json").send(errorBody(code, message));
}

/** Issue paths and messages only: zod 4 messages do not contain the input value. */
function describeZodError(error: ZodError, context: string | undefined): string {
  return error.issues
    .slice(0, 10)
    .map((issue) => {
      const path = [context, ...issue.path.map(String)].filter(Boolean).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

type AnyError = FastifyError & {
  validationContext?: string;
  code?: string;
  headers?: Record<string, string>;
};

/**
 * One error handler for the whole API: validation -> 400, HttpError (any status) and other 4xx
 * keep their status, everything else is logged and answered with a generic 500.
 */
export function errorHandler(error: AnyError, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ZodError) {
    return sendError(
      reply,
      400,
      "invalid_request",
      describeZodError(error, error.validationContext),
    );
  }
  if (error.validation) {
    return sendError(reply, 400, "invalid_request", error.message);
  }
  // An HttpError is a deliberate answer: keep its status and code, 5xx included (a 502
  // camera_error / notify_failed must not turn into "internal").
  if (error instanceof HttpError) {
    if (error.statusCode >= 500) request.log.warn({ code: error.code }, error.message);
    return sendError(reply, error.statusCode, error.code, error.message);
  }
  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  if (status >= 400 && status < 500) {
    const code = clientCode(status, error.code);
    // e.g. Content-Range: bytes */<size> on a 416 from @fastify/static (RFC 9110 15.5.17).
    if (error.headers) reply.headers(error.headers);
    return sendError(reply, status, code, error.message || "request failed");
  }
  request.log.error({ err: error }, "request failed");
  return sendError(
    reply,
    status >= 500 && status < 600 ? status : 500,
    "internal",
    "internal error",
  );
}

function clientCode(status: number, code: string | undefined): string {
  if (code && /^[a-z_]+$/.test(code)) return code;
  switch (status) {
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 415:
      return "unsupported_media_type";
    case 429:
      return "rate_limited";
    default:
      return "bad_request";
  }
}
