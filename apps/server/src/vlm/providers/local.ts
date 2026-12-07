// The local provider (docs/summaries-design.md 8.2): the supervised llama-server (server.ts) and
// its loopback-only client, behind the provider interface with phase 6 behaviour unchanged: the
// files and their sha256 are checked before any start (no_model otherwise), the server starts
// lazily and the queue stops it when idle, a 503 is "busy" (the job goes back as it was), and
// three failed starts in a row make it "failed" with one notification.
import { createHash } from "node:crypto";
import { accessSync, createReadStream, constants as fsConstants, statSync } from "node:fs";
import type { VlmTestResult } from "@doggodash/shared";
import type { Logger } from "../../log.js";
import type { BackoffOptions, SpawnFn } from "../../supervisor/supervisor.js";
import { type FetchLike, type LlamaClient, VlmBusyError } from "../client.js";
import {
  chatContent,
  chatRequest,
  parseAnswer,
  parseProseText,
  proseChatRequest,
} from "../prompt.js";
import { LlamaServer, type ServerPhase, type VlmConfig } from "../server.js";
import { ProviderAnswerError, ProviderBusyError, ProviderUnavailableError } from "./errors.js";
import type {
  CaptionProvider,
  CaptionRequest,
  ProseAnswer,
  ProviderAnswer,
  ProviderState,
} from "./types.js";

/** A 64x64 mid-grey JPEG: the connection test's only image (never footage). */
export const TEST_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgUFBcUFxsbGxsbGyAeICEhISAgICAhISEkJCQqKiokJCQhISQkKCgqKi4vLisrKisvLzIyMjw8OTlGRkhWVmf/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAQABAAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9k=",
  "base64",
);

function isExecutable(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

export interface LocalProviderOptions {
  cfg: VlmConfig;
  runDir: string;
  log: Logger;
  redact: (text: string) => string;
  now: () => number;
  spawn?: SpawnFn;
  fetch?: FetchLike;
  freePort?: () => Promise<number>;
  newKey?: () => string;
  rssOf?: (pid: number) => Promise<number | null>;
  sha256Of?: (file: string) => Promise<string>;
  startupTimeoutMs?: number;
  healthPollMs?: number;
  backoff?: Partial<BackoffOptions>;
}

export class LocalProvider implements CaptionProvider {
  readonly id = "local" as const;
  readonly server: LlamaServer;
  readonly #o: LocalProviderOptions;
  readonly #sha256Of: (file: string) => Promise<string>;
  readonly #hashCache = new Map<string, { key: string; sha: string }>();
  /** null: the files check out; otherwise a fixed reason (no paths). */
  #modelProblem: string | null = "not checked yet";
  #modelCheck: Promise<void> | null = null;
  /** The client prepare() got (a restarted server gets a new port and key). */
  #client: LlamaClient | null = null;

  constructor(o: LocalProviderOptions) {
    this.#o = o;
    this.#sha256Of = o.sha256Of ?? sha256File;
    this.server = new LlamaServer({
      cfg: o.cfg,
      runDir: o.runDir,
      log: o.log,
      redact: o.redact,
      now: o.now,
      ...(o.spawn ? { spawn: o.spawn } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.freePort ? { freePort: o.freePort } : {}),
      ...(o.newKey ? { newKey: o.newKey } : {}),
      ...(o.rssOf ? { rssOf: o.rssOf } : {}),
      ...(o.startupTimeoutMs !== undefined ? { startupTimeoutMs: o.startupTimeoutMs } : {}),
      ...(o.healthPollMs !== undefined ? { healthPollMs: o.healthPollMs } : {}),
      ...(o.backoff ? { backoff: o.backoff } : {}),
    });
  }

  get phase(): ServerPhase {
    return this.server.phase;
  }

  get modelProblem(): string | null {
    return this.#modelProblem;
  }

  state(): ProviderState {
    if (this.#modelProblem !== null) return { state: "no_model", reason: this.#modelProblem };
    switch (this.server.phase) {
      case "stopped":
        return { state: "idle", reason: null };
      case "starting":
        return { state: "starting", reason: null };
      case "ready":
        return { state: "ready", reason: null };
      case "backoff":
        return { state: "backoff", reason: "restarting after an exit" };
      case "failed":
        return { state: "failed", reason: "the VLM server failed to start 3 times in a row" };
    }
  }

  model(): { name: string; sha256: string | null } | null {
    const { cfg } = this.#o;
    return cfg.model_sha256 !== null ? { name: cfg.model_name, sha256: cfg.model_sha256 } : null;
  }

  rssBytes(): number | null {
    return this.server.rssBytes();
  }

  async #fileMatches(file: string, expected: string): Promise<boolean> {
    const st = statSync(file);
    const key = `${st.size}:${st.mtimeMs}`;
    const cached = this.#hashCache.get(file);
    if (cached?.key === key) return cached.sha === expected;
    const sha = await this.#sha256Of(file);
    this.#hashCache.set(file, { key, sha });
    return sha === expected;
  }

  async #checkModelNow(): Promise<void> {
    const { cfg, log } = this.#o;
    let problem: string | null = null;
    try {
      if (!isExecutable(cfg.server_binary)) {
        problem = "llama-server not installed (vlm.server_binary)";
      } else if (!isFile(cfg.model)) {
        problem = "VLM model file missing (vlm.model)";
      } else if (!isFile(cfg.mmproj)) {
        problem = "VLM projector file missing (vlm.mmproj)";
      } else if (cfg.model_sha256 === null || cfg.mmproj_sha256 === null) {
        problem = "vlm.model_sha256 and vlm.mmproj_sha256 are not set";
      } else if (!(await this.#fileMatches(cfg.model, cfg.model_sha256))) {
        problem = "VLM model sha256 mismatch (vlm.model)";
      } else if (!(await this.#fileMatches(cfg.mmproj, cfg.mmproj_sha256))) {
        problem = "VLM projector sha256 mismatch (vlm.mmproj)";
      }
    } catch (err) {
      log.warn({ err }, "could not check the VLM files");
      problem = "VLM files could not be read";
    }
    if (problem !== this.#modelProblem) {
      if (problem) log.warn({ reason: problem }, "VLM unavailable");
      else log.info("VLM files verified");
    }
    this.#modelProblem = problem;
  }

  /** Re-check the files (shared while one check runs). */
  checkModel(): Promise<void> {
    this.#modelCheck ??= this.#checkModelNow().finally(() => {
      this.#modelCheck = null;
    });
    return this.#modelCheck;
  }

  /** The files are checked once until they fail; a failing check is repeated every time. */
  async check(): Promise<boolean> {
    if (this.#modelProblem !== null) await this.checkModel();
    return this.#modelProblem === null;
  }

  async prepare(): Promise<"ready" | "busy" | "unavailable"> {
    try {
      this.#client = await this.server.ensureReady();
      return "ready";
    } catch (err) {
      this.#o.log.info({ err: (err as Error).message }, "VLM server not ready; jobs stay queued");
      return "unavailable";
    }
  }

  async #chat(body: unknown, signal: AbortSignal): Promise<unknown> {
    const client = this.#client ?? (await this.server.ensureReady());
    try {
      return await client.chat(body, signal);
    } catch (err) {
      if (err instanceof VlmBusyError) throw new ProviderBusyError("the VLM server is busy");
      throw err;
    }
  }

  async caption(req: CaptionRequest): Promise<ProviderAnswer> {
    const started = Date.now();
    const answer = parseAnswer(await this.#chat(chatRequest(req.kind, req.frames), req.signal));
    if (!answer) throw new ProviderAnswerError();
    const { cfg } = this.#o;
    return {
      answer,
      model: cfg.model_name,
      modelSha256: cfg.model_sha256,
      latencyMs: Math.max(0, Date.now() - started),
      usage: null,
      bytesSent: 0,
    };
  }

  async prose(input: string, signal: AbortSignal): Promise<ProseAnswer> {
    if (!(await this.check()))
      throw new ProviderUnavailableError("the local caption model is missing");
    if ((await this.prepare()) !== "ready") throw new ProviderUnavailableError();
    const content = chatContent(await this.#chat(proseChatRequest(input), signal));
    const text = content === null ? null : parseProseText(content);
    if (text === null) throw new ProviderAnswerError();
    return { text, model: this.#o.cfg.model_name, usage: null, bytesSent: 0 };
  }

  async test(signal: AbortSignal): Promise<VlmTestResult> {
    const model = this.#o.cfg.model_name;
    const result = (reason: VlmTestResult["reason"], latencyMs: number | null): VlmTestResult => ({
      ok: reason === "ok",
      provider: "local",
      model,
      latencyMs,
      reason,
    });
    await this.checkModel();
    if (this.#modelProblem !== null) return result("no_model", null);
    if ((await this.prepare()) !== "ready") return result("unavailable", null);
    const started = Date.now();
    try {
      const answer = parseAnswer(await this.#chat(chatRequest("track", [TEST_JPEG]), signal));
      return result(answer ? "ok" : "bad_answer", Math.max(0, Date.now() - started));
    } catch {
      return result(signal.aborted ? "timeout" : "unavailable", null);
    }
  }

  reset(): void {
    this.server.resetFailures();
  }

  async stop(): Promise<void> {
    this.#client = null;
    await this.server.stop();
  }
}
