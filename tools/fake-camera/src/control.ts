// Control API of the fake camera (loopback only), for tests and humans:
//   GET    /health                    -> {ok: true}
//   GET    /status                    -> cameras, open RTSP sessions, go2rtc consumers, faults, PTZ
//   GET    /faults                    -> active faults
//   POST   /faults {camera, kind, seconds, stream?}  kind: drop | freeze | refuse,
//          stream: main | sub (only that stream; absent: the whole camera)  -> 201 {fault}
//   DELETE /faults[?camera=&kind=]    -> ends faults now
//   POST   /ptz/:camera/move {x, y, seconds?} -> moves the head like the Tapo app would (external move)
// Example: curl -X POST 127.0.0.1:11985/faults -d '{"camera":"fake-1","kind":"drop","seconds":20}'

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { FAULT_KINDS, type FaultController, type FaultKind, parseFaultRequest } from "./faults.js";

export interface ControlServerOptions {
  port: number;
  host?: string;
  faults: FaultController;
  status: () => Promise<unknown>;
  /** External PTZ move (as if someone used the Tapo app). */
  externalMove?: (camera: string, x: number, y: number, seconds: number) => boolean;
}

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res
    .writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    .end(`${JSON.stringify(body, null, 2)}\n`);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

export async function startControlServer(
  opts: ControlServerOptions,
): Promise<{ port: number; close(): Promise<void> }> {
  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
    if (req.method === "GET" && path === "/status") return send(res, 200, await opts.status());
    if (path === "/faults") {
      if (req.method === "GET") return send(res, 200, { faults: opts.faults.active() });
      if (req.method === "POST") {
        let body: unknown;
        try {
          body = await readJson(req);
        } catch {
          return send(res, 400, { error: "body must be JSON" });
        }
        const parsed = parseFaultRequest(body, opts.faults.cameras);
        if (typeof parsed === "string") return send(res, 400, { error: parsed });
        return send(res, 201, { fault: opts.faults.inject(parsed) });
      }
      if (req.method === "DELETE") {
        const camera = url.searchParams.get("camera") ?? undefined;
        const kind = url.searchParams.get("kind") ?? undefined;
        if (camera !== undefined && !opts.faults.cameras.includes(camera)) {
          return send(res, 400, { error: "unknown camera" });
        }
        if (kind !== undefined && !(FAULT_KINDS as readonly string[]).includes(kind)) {
          return send(res, 400, { error: "unknown kind" });
        }
        return send(res, 200, {
          cleared: opts.faults.clear(camera, kind as FaultKind | undefined),
        });
      }
      return send(res, 405, { error: "method not allowed" });
    }
    const ptz = /^\/ptz\/([\w-]+)\/move$/.exec(path);
    if (ptz && req.method === "POST" && opts.externalMove) {
      let body: Record<string, unknown>;
      try {
        body = (await readJson(req)) as Record<string, unknown>;
      } catch {
        return send(res, 400, { error: "body must be JSON" });
      }
      const x = Number(body["x"] ?? 0);
      const y = Number(body["y"] ?? 0);
      const seconds = Number(body["seconds"] ?? 1);
      if (![x, y, seconds].every(Number.isFinite) || seconds <= 0 || seconds > 60) {
        return send(res, 400, { error: "x, y in -1..1 and seconds in (0, 60] expected" });
      }
      if (!opts.externalMove(ptz[1] ?? "", x, y, seconds)) {
        return send(res, 404, { error: "unknown camera" });
      }
      return send(res, 202, { ok: true });
    }
    return send(res, 404, { error: "not found" });
  };

  const server: Server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (!res.headersSent) send(res, 500, { error: (err as Error).message });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host ?? "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  return {
    port: typeof addr === "object" && addr ? addr.port : opts.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
