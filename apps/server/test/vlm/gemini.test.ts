// Gemini provider (docs/summaries-design.md 8.3, 8.4, 8.9). Every request goes to
// fake-gemini-server.ts through an injected fetch that throws for any other host: no real
// network call and no real key ("test-key-not-real") anywhere.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, type Db } from "@doggodash/db";
import { defaultGeminiSettings, type GeminiSettings, parseServerConfig } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretFile, Secrets } from "../../src/secrets.js";
import { EGRESS_ACTIONS, egressUsageSince } from "../../src/vlm/egress.js";
import { ANSWER_SCHEMA, geminiSchema } from "../../src/vlm/prompt.js";
import {
  ProviderAnswerError,
  ProviderAuthError,
  ProviderBlockedError,
  ProviderBusyError,
  ProviderRejectedError,
  ProviderUnavailableError,
} from "../../src/vlm/providers/errors.js";
import {
  BACKOFF_INITIAL_MS,
  GeminiProvider,
  type GeminiProviderOptions,
} from "../../src/vlm/providers/gemini.js";
import {
  GEMINI_ORIGIN,
  generateContentUrl,
  parseRetryAfter,
  retryInfoMs,
} from "../../src/vlm/providers/gemini-http.js";
import { memoryDb, tempDir, testServerYaml } from "../helpers.js";
import {
  capturingLogger,
  FakeGeminiServer,
  GEMINI_ANSWER,
  TEST_GEMINI_KEY,
} from "./fake-gemini-server.js";

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const FRAMES = [0, 1, 2, 3].map((i) => Buffer.from([0xff, 0xd8, i, 0xff, 0xd9]));
const JOB = { jobId: 7, subjectKind: "track" as const, subjectId: 42 };

describe("gemini-http", () => {
  it("builds every URL from the fixed origin and refuses a bad model id", () => {
    expect(generateContentUrl("gemini-3.5-flash-lite")).toBe(
      `${GEMINI_ORIGIN}/v1beta/models/gemini-3.5-flash-lite:generateContent`,
    );
    for (const bad of ["gpt-4", "gemini-../../x", "gemini-a/b", "gemini-A", "gemini-a?key=x"]) {
      expect(() => generateContentUrl(bad)).toThrow();
    }
  });

  it("reads Retry-After (seconds or a date) and RetryInfo", () => {
    expect(parseRetryAfter("3", 0)).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter(null, 0)).toBeNull();
    expect(retryInfoMs({ error: { details: [{ retryDelay: "1.5s" }] } })).toBe(1500);
    expect(retryInfoMs({})).toBeNull();
  });

  it("sends Gemini only the schema keywords it takes everywhere", () => {
    const schema = JSON.stringify(geminiSchema(ANSWER_SCHEMA));
    expect(schema).not.toContain("additionalProperties");
    expect(schema).not.toContain("minLength");
    expect(schema).toContain("maxLength");
  });
});

describe("GeminiProvider", () => {
  let fake: FakeGeminiServer;
  let db: Db;
  let dir: string;
  let cleanup: () => void;
  let now: number;
  let settings: GeminiSettings;
  let key: SecretFile;
  let secrets: Secrets;
  let captured: ReturnType<typeof capturingLogger>;
  let sleeps: number[];
  let authFailures: number;

  beforeEach(async () => {
    fake = await new FakeGeminiServer().start();
    db = memoryDb().db;
    ({ dir, cleanup } = tempDir("dd-gemini-"));
    now = T0;
    settings = defaultGeminiSettings();
    secrets = new Secrets();
    key = new SecretFile(join(dir, "secrets", "gemini-api-key"), secrets);
    key.write(TEST_GEMINI_KEY);
    captured = capturingLogger();
    sleeps = [];
    authFailures = 0;
  });

  afterEach(async () => {
    await fake.stop();
    cleanup();
  });

  function provider(over: Partial<GeminiProviderOptions> = {}): GeminiProvider {
    return new GeminiProvider({
      cfg: { allow: true, api_key_file: key.path, timeout_s: 30 },
      settings: () => settings,
      key,
      db,
      log: captured.log,
      now: () => now,
      fetch: fake.fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
      onAuthFailed: () => {
        authFailures += 1;
      },
      ...over,
    });
  }

  const caption = (p: GeminiProvider, signal = new AbortController().signal) =>
    p.caption({ kind: "track", frames: FRAMES, signal, job: JOB });

  const egressRows = () =>
    db
      .select()
      .from(auditLog)
      .all()
      .map((r) => ({ ...r, detail: JSON.parse(r.detail ?? "null") }));

  it("the injected fetch reaches only the fixed origin", async () => {
    await expect(fake.fetch("https://example.com/v1beta/models/x:generateContent")).rejects.toThrow(
      /refused/,
    );
    await expect(fake.fetch("http://generativelanguage.googleapis.com/")).rejects.toThrow();
  });

  it("captions: key only in x-goog-api-key, frames and the fixed prompt only, one audit row", async () => {
    const p = provider();
    fake.script.push({ kind: "ok", thought: true });
    const result = await caption(p);
    expect(result.answer.text).toBe(GEMINI_ANSWER.caption);
    expect(result.answer.behaviours.digging).toBe(0.9);
    expect(result).toMatchObject({
      model: "gemini-3.5-flash-lite",
      modelSha256: null,
      usage: { inputTokens: 1800, outputTokens: 100 },
    });
    expect(result.bytesSent).toBeGreaterThan(0);
    // The request: one POST, the key in its header only, redirects refused.
    expect(fake.fetches).toHaveLength(1);
    const f = fake.fetches[0];
    expect(f?.url).toBe(`${GEMINI_ORIGIN}/v1beta/models/gemini-3.5-flash-lite:generateContent`);
    expect(f?.url).not.toContain(TEST_GEMINI_KEY);
    expect(f?.redirect).toBe("error");
    expect(f?.headers["x-goog-api-key"]).toBe(TEST_GEMINI_KEY);
    expect(Object.keys(f?.headers ?? {}).sort()).toEqual(["content-type", "x-goog-api-key"]);
    const req = fake.requests[0];
    expect(req?.rawBody).not.toContain(TEST_GEMINI_KEY);
    expect(Object.keys(req?.body ?? {}).sort()).toEqual(["contents", "generationConfig"]);
    const parts = req?.body.contents?.[0]?.parts ?? [];
    expect(parts).toHaveLength(FRAMES.length + 1);
    for (const [i, frame] of FRAMES.entries()) {
      expect(parts[i]).toEqual({
        inlineData: { mimeType: "image/jpeg", data: frame.toString("base64") },
      });
    }
    const text = (parts.at(-1) as { text: string }).text;
    expect(Object.keys(parts.at(-1) ?? {})).toEqual(["text"]);
    expect(text).toContain("the dog");
    // No ids, cameras or times in the prompt.
    expect(text).not.toMatch(/fake-1|42|\b7\b|2026/);
    expect(req?.body.generationConfig).toMatchObject({
      responseMimeType: "application/json",
      maxOutputTokens: 1024,
      thinkingConfig: { thinkingLevel: "LOW" },
      mediaResolution: "MEDIA_RESOLUTION_MEDIUM",
    });
    // One egress row: ids, counts, bytes and tokens only.
    const rows = egressRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "system", action: EGRESS_ACTIONS.caption, ip: null });
    expect(rows[0]?.detail).toEqual({
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      modelVersion: "gemini-3.5-flash-lite",
      jobId: 7,
      subjectKind: "track",
      subjectId: 42,
      frames: 4,
      attempts: 1,
      bytesSent: result.bytesSent,
      httpStatus: 200,
      outcome: "ok",
      inputTokens: 1800,
      outputTokens: 100,
      latencyMs: expect.any(Number),
    });
    expect(egressUsageSince(db, T0 - 1)).toEqual({
      calls: 1,
      inputTokens: 1800,
      outputTokens: 100,
    });
    expect(p.state().state).toBe("ready");
  });

  it("retries 429 (honouring Retry-After) and 503, then answers", async () => {
    const p = provider();
    fake.script.push(
      { kind: "status", status: 429, headers: { "retry-after": "7" } },
      { kind: "status", status: 503 },
      { kind: "ok" },
    );
    const result = await caption(p);
    expect(result.answer.text).toBe(GEMINI_ANSWER.caption);
    expect(fake.requests).toHaveLength(3);
    expect(sleeps).toEqual([7000, 4000]);
    expect(egressRows()[0]?.detail).toMatchObject({ attempts: 3, outcome: "ok" });
  });

  it("caps a long Retry-After at 30 s", async () => {
    const p = provider();
    fake.script.push({ kind: "status", status: 429, headers: { "retry-after": "600" } });
    await caption(p);
    expect(sleeps).toEqual([30_000]);
  });

  it("gives up after 2 retries: busy, then backs off 5 min doubling", async () => {
    const p = provider();
    for (let i = 0; i < 3; i++) fake.script.push({ kind: "status", status: 503 });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderBusyError);
    expect(fake.requests).toHaveLength(3);
    expect(p.state().state).toBe("backoff");
    expect(p.backoffUntilMs()).toBe(T0 + BACKOFF_INITIAL_MS);
    // Nothing is sent while backing off.
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.requests).toHaveLength(3);
    now += BACKOFF_INITIAL_MS;
    for (let i = 0; i < 3; i++) fake.script.push({ kind: "status", status: 500 });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderBusyError);
    expect(p.backoffUntilMs()).toBe(now + 2 * BACKOFF_INITIAL_MS);
    expect(egressRows().map((r) => r.detail.outcome)).toEqual(["transient", "transient"]);
  });

  it("maps 400 to rejected and 401/402/403 to auth_failed with one notification", async () => {
    const p = provider();
    fake.script.push({ kind: "status", status: 400 });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderRejectedError);
    expect(fake.requests).toHaveLength(1);
    for (const status of [403, 401]) {
      p.reset();
      fake.script.push({ kind: "status", status });
      await expect(caption(p)).rejects.toBeInstanceOf(ProviderAuthError);
    }
    expect(p.state()).toEqual({ state: "auth_failed", reason: expect.any(String) });
    // Paused: nothing more is sent and no second notification.
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.requests).toHaveLength(3);
    expect(authFailures).toBe(2); // once per auth failure after a reset, never per call
    expect(egressRows().map((r) => r.detail.outcome)).toEqual([
      "rejected",
      "auth_failed",
      "auth_failed",
    ]);
    // A passing test clears it.
    expect(await p.test(new AbortController().signal)).toMatchObject({ ok: true, reason: "ok" });
    expect(p.state().state).not.toBe("auth_failed");
  });

  it("billing (402) is an auth failure too", async () => {
    const p = provider();
    fake.script.push({ kind: "status", status: 402 });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderAuthError);
    expect(authFailures).toBe(1);
  });

  it("blocked prompts and safety stops are skipped; truncated or bad JSON is a bad answer", async () => {
    const p = provider();
    fake.script.push({ kind: "blocked_prompt" }, { kind: "finish", reason: "SAFETY" });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderBlockedError);
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderBlockedError);
    fake.script.push(
      { kind: "finish", reason: "MAX_TOKENS" },
      { kind: "malformed" },
      { kind: "ok", answer: { caption: "", behaviours: {}, dogsVisible: 1 } },
    );
    for (let i = 0; i < 3; i++) {
      await expect(caption(p)).rejects.toBeInstanceOf(ProviderAnswerError);
    }
    expect(egressRows().map((r) => r.detail.outcome)).toEqual([
      "blocked",
      "blocked",
      "bad_answer",
      "bad_answer",
      "bad_answer",
    ]);
  });

  it("times out a slow answer per call", async () => {
    const p = provider({ timeoutMs: 50 });
    for (let i = 0; i < 3; i++) fake.script.push({ kind: "slow", delayMs: 400 });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderBusyError);
    expect(egressRows()[0]?.detail).toMatchObject({ outcome: "timeout", attempts: 3 });
  });

  it("refuses redirects", async () => {
    const p = provider();
    for (let i = 0; i < 3; i++) fake.script.push({ kind: "redirect" });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderBusyError);
    expect(fake.fetches.every((f) => f.redirect === "error")).toBe(true);
    expect(fake.fetches.every((f) => f.url.startsWith(GEMINI_ORIGIN))).toBe(true);
  });

  it("an abort is not retried", async () => {
    const p = provider();
    fake.script.push({ kind: "slow", delayMs: 300 });
    const controller = new AbortController();
    const pending = caption(p, controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toBeDefined();
    expect(fake.requests).toHaveLength(1);
    expect(egressRows()[0]?.detail.outcome).toBe("aborted");
  });

  it("sends nothing when the host forbids it, without a key or with a 0644 key file", async () => {
    const off = provider({ cfg: { allow: false, api_key_file: key.path, timeout_s: 30 } });
    expect(off.state().state).toBe("cloud_disabled");
    await expect(caption(off)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(await off.test(new AbortController().signal)).toMatchObject({
      ok: false,
      reason: "cloud_disabled",
      latencyMs: null,
    });
    const p = provider();
    chmodSync(key.path, 0o644);
    expect(p.state()).toEqual({ state: "no_key", reason: "the Gemini key file must be mode 0600" });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderUnavailableError);
    key.remove();
    expect(p.state().state).toBe("no_key");
    expect(p.keySet()).toBe(false);
    expect((await p.test(new AbortController().signal)).reason).toBe("no_key");
    expect(fake.requests).toHaveLength(0);
    expect(egressRows()).toHaveLength(0);
  });

  it("stops at the daily cap (captions and prose count)", async () => {
    settings = { ...settings, maxCallsPerDay: 2 };
    const p = provider();
    await caption(p);
    fake.script.push({ kind: "prose", prose: "[DOG1] had a quiet day." });
    const prose = await p.prose("Rewrite: [DOG1] was seen twice.", new AbortController().signal);
    expect(prose).toMatchObject({
      text: "[DOG1] had a quiet day.",
      model: "gemini-3.5-flash-lite",
    });
    expect(p.state().state).toBe("daily_cap");
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.requests).toHaveLength(2);
    // The prose request is text only.
    const proseReq = fake.requests[1];
    expect(proseReq?.body.contents?.[0]?.parts).toEqual([
      { text: "Rewrite: [DOG1] was seen twice." },
    ]);
    expect(egressRows().map((r) => [r.action, r.detail.frames])).toEqual([
      [EGRESS_ACTIONS.caption, 4],
      [EGRESS_ACTIONS.prose, 0],
    ]);
    // Rolling 24 h.
    now += 24 * 60 * 60_000 + 1;
    expect(p.state().state).not.toBe("daily_cap");
  });

  it("the daily cap holds for captions and prose running at once", async () => {
    settings = { ...settings, maxCallsPerDay: 1 };
    const p = provider();
    fake.script.push({ kind: "slow", delayMs: 100 }, { kind: "prose", prose: "[DOG1] slept." });
    const [captioned, prosed] = await Promise.allSettled([
      caption(p),
      p.prose("Rewrite: [DOG1] slept.", new AbortController().signal),
    ]);
    expect(captioned.status).toBe("fulfilled");
    expect(prosed.status).toBe("rejected");
    expect((prosed as PromiseRejectedResult).reason).toBeInstanceOf(ProviderUnavailableError);
    expect(fake.requests).toHaveLength(1);
    expect(p.usage24h().calls).toBe(1);
    expect(p.state().state).toBe("daily_cap");
  });

  it("counts every retry against the daily cap and stops retrying at it", async () => {
    settings = { ...settings, maxCallsPerDay: 2 };
    const p = provider();
    for (let i = 0; i < 3; i++) fake.script.push({ kind: "status", status: 503 });
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderUnavailableError);
    // Two requests, never the third attempt.
    expect(fake.requests).toHaveLength(2);
    expect(egressRows().map((r) => r.detail.attempts)).toEqual([2]);
    expect(p.usage24h().calls).toBe(2);
    expect(p.state().state).toBe("daily_cap");
    await expect(caption(p)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.requests).toHaveLength(2);
  });

  it("refuses a model id that fails the regex before sending", async () => {
    settings = { ...settings, model: "gemini-x/../../evil" };
    await expect(caption(provider())).rejects.toBeInstanceOf(ProviderRejectedError);
    expect(fake.requests).toHaveLength(0);
  });

  it("connection test: synthetic image, no retries, no audit row of its own", async () => {
    const p = provider();
    expect(await p.test(new AbortController().signal)).toMatchObject({
      ok: true,
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      reason: "ok",
    });
    const parts = fake.requests[0]?.body.contents?.[0]?.parts ?? [];
    expect(parts).toHaveLength(2);
    fake.script.push({ kind: "status", status: 429 });
    expect((await p.test(new AbortController().signal)).reason).toBe("rate_limited");
    fake.script.push({ kind: "status", status: 503 });
    expect((await p.test(new AbortController().signal)).reason).toBe("unavailable");
    fake.script.push({ kind: "malformed" });
    expect((await p.test(new AbortController().signal)).reason).toBe("ok");
    fake.script.push({ kind: "blocked_prompt" });
    expect((await p.test(new AbortController().signal)).reason).toBe("bad_answer");
    fake.script.push({ kind: "status", status: 403 });
    expect((await p.test(new AbortController().signal)).reason).toBe("auth_failed");
    expect(fake.requests).toHaveLength(6);
    expect(egressRows()).toHaveLength(0);
    // A failed test never starts a backoff.
    expect(p.backoffUntilMs()).toBeNull();
  });

  it("never writes the key to a log line", async () => {
    const p = provider();
    fake.script.push(
      { kind: "status", status: 503 },
      { kind: "status", status: 503 },
      { kind: "status", status: 503 },
      { kind: "status", status: 403 },
    );
    await expect(caption(p)).rejects.toBeDefined();
    now += BACKOFF_INITIAL_MS;
    await expect(caption(p)).rejects.toBeDefined();
    expect(captured.lines.length).toBeGreaterThan(0);
    expect(captured.lines.join("\n")).not.toContain(TEST_GEMINI_KEY);
    expect(JSON.stringify(egressRows())).not.toContain(TEST_GEMINI_KEY);
  });
});

describe("server config: vlm.gemini", () => {
  it("defaults the key file under the data dir and allows Gemini unless the host says no", () => {
    const { dir, cleanup } = tempDir("dd-gemini-cfg-");
    try {
      const cfg = parseServerConfig(testServerYaml(dir), { baseDir: dir });
      expect(cfg.vlm.gemini).toEqual({
        allow: true,
        api_key_file: join(dir, "secrets", "gemini-api-key"),
        timeout_s: 30,
      });
      mkdirSync(join(dir, "s"));
      writeFileSync(join(dir, "s", "k"), "");
      const off = parseServerConfig(
        testServerYaml(dir, "vlm:\n  gemini:\n    allow: false\n    api_key_file: s/k\n"),
        { baseDir: dir },
      );
      expect(off.vlm.gemini.allow).toBe(false);
      expect(off.vlm.gemini.api_key_file).toBe(join(dir, "s", "k"));
    } finally {
      cleanup();
    }
  });
});
