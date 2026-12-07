// A stand-in for the Gemini API (docs/summaries-design.md 8.9): an HTTP server on 127.0.0.1 that
// implements POST /v1beta/models/{model}:generateContent, records every request and plays
// scripted answers. Tests reach it only through fakeGeminiFetch(), which rewrites the fixed
// origin to this server and throws for any other host, so a test that would reach Google fails.
// No real key is used anywhere: tests use "test-key-not-real".
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import pino from "pino";
import type { Logger } from "../../src/log.js";
import type { FetchLike } from "../../src/vlm/client.js";
import { GEMINI_ORIGIN } from "../../src/vlm/providers/gemini-http.js";

export const TEST_GEMINI_KEY = "test-key-not-real";

/** A logger that keeps every line (to prove the key never reaches a log). */
export function capturingLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { log: pino({ level: "debug" }, stream) as unknown as Logger, lines };
}

export const GEMINI_ANSWER = {
  caption: "The dog sniffs along the fence and then digs near the corner.",
  behaviours: { eating: 0, digging: 0.9, toileting: 0, drinking: 0, playing: 0.1, sleeping: 0 },
  dogsVisible: 1,
};

export type GeminiScript =
  | { kind: "ok"; answer?: unknown; thought?: boolean }
  | { kind: "prose"; prose: string }
  | { kind: "status"; status: number; headers?: Record<string, string>; body?: unknown }
  | { kind: "blocked_prompt" }
  | { kind: "finish"; reason: string }
  | { kind: "malformed" }
  | { kind: "slow"; delayMs: number }
  | { kind: "redirect" };

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: {
    contents?: { role?: string; parts?: Record<string, unknown>[] }[];
    generationConfig?: Record<string, unknown>;
    [key: string]: unknown;
  };
  rawBody: string;
}

export interface FetchRecord {
  url: string;
  redirect: RequestInit["redirect"];
  headers: Record<string, string>;
}

function okBody(text: string, thought = false) {
  return {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            ...(thought ? [{ text: "Let me look at the frames.", thought: true }] : []),
            { text },
          ],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 1800, candidatesTokenCount: 60, thoughtsTokenCount: 40 },
    modelVersion: "gemini-3.5-flash-lite",
  };
}

export class FakeGeminiServer {
  readonly requests: RecordedRequest[] = [];
  readonly fetches: FetchRecord[] = [];
  /** Played in order; when empty, every request answers ok with GEMINI_ANSWER. */
  readonly script: GeminiScript[] = [];
  #server: Server | null = null;
  #port = 0;

  async start(): Promise<this> {
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    this.#port = (this.#server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get origin(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  /**
   * The fetch tests inject: only GEMINI_ORIGIN is allowed (rewritten to this server); any other
   * host throws, so nothing can reach the network.
   */
  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.origin !== GEMINI_ORIGIN) {
      throw new Error(`test fetch refused a request to ${url.origin}`);
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    this.fetches.push({ url: input, redirect: init?.redirect, headers });
    return fetch(`${this.origin}${url.pathname}${url.search}`, init);
  };

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body: RecordedRequest["body"] = {};
    try {
      body = JSON.parse(rawBody) as RecordedRequest["body"];
    } catch {
      // recorded raw
    }
    this.requests.push({
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body,
      rawBody,
    });
    if (req.method !== "POST" || !/^\/v1beta\/models\/[^/]+:generateContent$/.test(req.url ?? "")) {
      res.writeHead(404).end();
      return;
    }
    const step = this.script.shift() ?? { kind: "ok" };
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    switch (step.kind) {
      case "ok":
        json(200, okBody(JSON.stringify(step.answer ?? GEMINI_ANSWER), step.thought));
        return;
      case "prose":
        json(200, okBody(JSON.stringify({ prose: step.prose })));
        return;
      case "status":
        json(
          step.status,
          step.body ?? { error: { code: step.status, message: "scripted" } },
          step.headers,
        );
        return;
      case "blocked_prompt":
        json(200, { promptFeedback: { blockReason: "SAFETY" } });
        return;
      case "finish":
        json(200, {
          candidates: [{ content: { parts: [{ text: "{" }] }, finishReason: step.reason }],
        });
        return;
      case "malformed":
        json(200, okBody("this is not JSON"));
        return;
      case "slow":
        await new Promise((r) => setTimeout(r, step.delayMs));
        if (!res.destroyed) json(200, okBody(JSON.stringify(GEMINI_ANSWER)));
        return;
      case "redirect":
        res.writeHead(302, { location: "https://example.invalid/elsewhere" }).end();
        return;
    }
  }
}
