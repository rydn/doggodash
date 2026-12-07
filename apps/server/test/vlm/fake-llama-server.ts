// A stand-in for llama.cpp's llama-server, plugged into the ProcessSupervisor's spawn seam: on
// spawn it parses --host/--port, takes the key from LLAMA_API_KEY and serves GET /health (503
// while "loading", then 200) and POST /v1/chat/completions (Bearer key, 401 otherwise) on that
// loopback port. It records every chat request so tests can check what was sent. Modes:
// ok (answers `answer`), busy (503), bad_json (content that is not JSON), error (500),
// never_ready (/health stays 503), crash (the process exits right after spawning).
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { PassThrough } from "node:stream";
import type { SpawnFn } from "../../src/supervisor/supervisor.js";

export type FakeLlamaMode = "ok" | "busy" | "bad_json" | "error" | "never_ready" | "crash";

export interface FakeSpawnCall {
  command: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
}

export interface ChatRecord {
  authorization: string | undefined;
  body: {
    temperature?: number;
    response_format?: { type?: string };
    messages?: { content?: { type: string; image_url?: { url: string }; text?: string }[] }[];
  };
}

export const DEFAULT_ANSWER = {
  caption: "The dog sniffs the grass, then digs a small hole near the fence.",
  behaviours: {
    eating: 0.05,
    digging: 0.9,
    toileting: 0.1,
    drinking: 0,
    playing: 0.2,
    sleeping: 0,
  },
  dogsVisible: 1,
};

class FakeLlamaProcess extends EventEmitter {
  static nextPid = 52_000;
  readonly pid = FakeLlamaProcess.nextPid++;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  exited = false;
  readonly #onExit: () => Promise<void>;

  constructor(onExit: () => Promise<void>) {
    super();
    this.#onExit = onExit;
  }

  kill(signal = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (!this.exited) {
      this.exited = true;
      void this.#onExit().then(() => this.#exit(0, null));
    }
    return true;
  }

  crash(code = 1): void {
    if (this.exited) return;
    this.exited = true;
    void this.#onExit().then(() => this.#exit(code, null));
  }

  #exit(code: number | null, signal: string | null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }
}

export class FakeLlamaServer {
  mode: FakeLlamaMode = "ok";
  answer: unknown = DEFAULT_ANSWER;
  /** /health answers 503 for this many probes after each spawn. */
  loadingProbes = 1;
  readonly calls: FakeSpawnCall[] = [];
  readonly chats: ChatRecord[] = [];
  readonly processes: FakeLlamaProcess[] = [];
  #server: Server | null = null;

  get running(): boolean {
    return this.#server !== null;
  }

  readonly spawn: SpawnFn = (command, args, options) => {
    const env = (options.env ?? {}) as Record<string, string | undefined>;
    this.calls.push({ command, args, env });
    const proc = new FakeLlamaProcess(() => this.#close());
    this.processes.push(proc);
    const host = args[args.indexOf("--host") + 1];
    const port = Number(args[args.indexOf("--port") + 1]);
    const key = env["LLAMA_API_KEY"];
    if (this.mode === "crash" || host !== "127.0.0.1" || !key) {
      setImmediate(() => {
        proc.emit("spawn");
        setImmediate(() => proc.crash(1));
      });
      return proc as unknown as ChildProcess;
    }
    let probes = 0;
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        probes += 1;
        const loading = this.mode === "never_ready" || probes <= this.loadingProbes;
        res.writeHead(loading ? 503 : 200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(loading ? { error: { message: "Loading model" } } : { status: "ok" }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        if (req.headers.authorization !== `Bearer ${key}`) {
          res.writeHead(401).end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          this.chats.push({
            authorization: req.headers.authorization,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
          if (this.mode === "busy") {
            res.writeHead(503).end();
            return;
          }
          if (this.mode === "error") {
            res.writeHead(500).end();
            return;
          }
          const content = this.mode === "bad_json" ? "the dog digs" : JSON.stringify(this.answer);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(port, "127.0.0.1", () => proc.emit("spawn"));
    this.#server = server;
    return proc as unknown as ChildProcess;
  };

  async #close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Crash the running process (it exits without being asked). */
  crashRunning(): void {
    this.processes.at(-1)?.crash(1);
  }
}
