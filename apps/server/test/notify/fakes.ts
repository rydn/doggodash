import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createAuth } from "../../src/auth/index.js";
import type { Core } from "../../src/services.js";

/** A clock tests move by hand. */
export function fakeClock(start = Date.UTC(2026, 11, 4, 12, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

export interface StubRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * A local HTTP server standing in for ntfy (tests never reach a public ntfy server). Every
 * request is recorded; `respond` picks the answer for the n-th request (1-based).
 */
export async function startNtfyStub() {
  const requests: StubRequest[] = [];
  let respond: (n: number) => { status: number; body?: string } = () => ({
    status: 200,
    body: '{"id":"stub","event":"message"}',
  });
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const answer = respond(requests.length);
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body ?? "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    respondWith(fn: (n: number) => { status: number; body?: string }) {
      respond = fn;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** extra server yaml pointing notify at the stub. */
export function ntfyYaml(url: string, topic = "dd-test"): string {
  return `notify:\n  ntfy_url: ${url}\n  ntfy_topic: ${topic}\n`;
}

/** Auth stand-in: cookie dd_session=good is a session of user 1 ("admin"). */
export function fakeAuth(core: Core) {
  return {
    ...createAuth(core),
    async authenticate(request: { headers: { cookie?: string | undefined } }) {
      return request.headers.cookie?.includes("dd_session=good")
        ? { id: 1, username: "admin" }
        : null;
    },
  };
}

/** inject() options of an authenticated request (with the CSRF header for non-GETs). */
export const AUTHED = { cookies: { dd_session: "good" }, headers: { "x-doggodash": "1" } };
