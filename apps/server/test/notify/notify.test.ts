import { notifications } from "@doggodash/db";
import type { ServerEvent } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHttpServer } from "../../src/http/server.js";
import { createNotify, type NotifyOptions } from "../../src/notify/index.js";
import {
  buildNtfyRequest,
  describeSendError,
  encodeHeaderValue,
  NtfyHttpError,
} from "../../src/notify/ntfy.js";
import {
  MAX_ATTEMPTS,
  nextAttemptDueMs,
  RETRY_MAX_MS,
  retryDelayMs,
  SKIP_DISABLED,
  SKIP_NOT_CONFIGURED,
  SKIP_RATE_LIMITED,
  tagsFor,
  toggleFor,
} from "../../src/notify/policy.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { AUTHED, fakeAuth, fakeClock, ntfyYaml, startNtfyStub } from "./fakes.js";

const TOKEN = "tk_stubtoken0123456789";

describe("ntfy request", () => {
  it("POSTs the body to <url>/<topic> with Title, Priority, Tags and the bearer token", () => {
    const req = buildNtfyRequest(
      { url: "http://127.0.0.1:2586/", topic: "doggodash", token: TOKEN },
      { title: "Garden 1 is offline", body: "No video.", priority: 9, tags: ["warning", "x y"] },
    );
    expect(req).toEqual({
      url: "http://127.0.0.1:2586/doggodash",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: "Garden 1 is offline",
        Priority: "5",
        Tags: "warning,xy",
        Authorization: `Bearer ${TOKEN}`,
      },
      body: "No video.",
    });
    const open = buildNtfyRequest(
      { url: "http://127.0.0.1:2586", topic: "doggodash", token: null },
      { title: "t", body: "b", priority: 3, tags: [] },
    );
    expect(open.headers).not.toHaveProperty("Authorization");
    expect(open.headers).not.toHaveProperty("Tags");
  });

  it("encodes non-ASCII titles as RFC 2047 words and drops line breaks", () => {
    expect(encodeHeaderValue("Gärten\r\nX-Evil: 1")).toBe(
      `=?UTF-8?B?${Buffer.from("Gärten X-Evil: 1").toString("base64")}?=`,
    );
    expect(encodeHeaderValue("plain\nline")).toBe("plain line");
  });

  it("describes failures without the URL or token", () => {
    expect(describeSendError(new NtfyHttpError(401, "unauthorized"))).toBe(
      "ntfy answered HTTP 401: unauthorized",
    );
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error(`connect ECONNREFUSED http://u:${TOKEN}@host`), {
        code: "ECONNREFUSED",
      }),
    });
    expect(describeSendError(refused)).toBe("ntfy unreachable (ECONNREFUSED)");
    expect(describeSendError(new DOMException("t", "TimeoutError"))).toBe(
      "ntfy did not answer in time",
    );
  });

  it("backs off 5 s, 10 s, 20 s ... up to 10 min", () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([5000, 10_000, 20_000, 40_000]);
    expect(retryDelayMs(20)).toBe(RETRY_MAX_MS);
    expect(nextAttemptDueMs(1000, 0)).toBe(1000);
    expect(nextAttemptDueMs(1000, 2)).toBe(1000 + 5000 + 10_000);
  });
});

describe("notify outbox", () => {
  let dir: string;
  let cleanup: () => void;
  let stub: Awaited<ReturnType<typeof startNtfyStub>>;
  let services: Services;
  let clock: ReturnType<typeof fakeClock>;
  let events: ServerEvent[];

  function outbox(options: NotifyOptions = {}) {
    return createNotify(
      { ...services, clock },
      { env: { DOGGODASH_NTFY_TOKEN: TOKEN }, ...options },
    );
  }

  function rows() {
    return services.db.db.select().from(notifications).all();
  }

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    stub = await startNtfyStub();
    services = testServices(dir, { extraServerYaml: ntfyYaml(stub.url) });
    clock = fakeClock();
    events = [];
    services.events.subscribe((e) => events.push(e));
  });
  afterEach(async () => {
    await stub.close();
    services.db.sqlite.close();
    cleanup();
  });

  it("stores the row, emits notification.created and sends it to ntfy", async () => {
    const notify = outbox();
    await notify.start();
    await notify.notify({
      kind: "camera_offline",
      cameraId: "fake-1",
      title: "Gärten is offline",
      body: "No video from Gärten for 3 min.",
      priority: 4,
      dedupeKey: "camera_offline:fake-1",
    });
    await notify.deliverDue();
    await notify.stop();

    expect(stub.requests).toHaveLength(1);
    const [req] = stub.requests;
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/dd-test");
    expect(req?.headers["title"]).toBe(
      `=?UTF-8?B?${Buffer.from("Gärten is offline").toString("base64")}?=`,
    );
    expect(req?.headers["priority"]).toBe("4");
    expect(req?.headers["tags"]).toBe("warning,camera_offline");
    expect(req?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(req?.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(req?.body).toBe("No video from Gärten for 3 min.");

    const [row] = rows();
    expect(row).toMatchObject({
      kind: "camera_offline",
      cameraId: "fake-1",
      priority: 4,
      attempts: 1,
      error: null,
      sentMs: clock.now(),
    });
    expect(events).toEqual([
      {
        type: "notification.created",
        notification: expect.objectContaining({
          id: row?.id,
          kind: "camera_offline",
          sentMs: null,
        }),
      },
    ]);
  });

  it("retries with backoff until ntfy accepts", async () => {
    stub.respondWith((n) => (n <= 2 ? { status: 503 } : { status: 200 }));
    const notify = outbox();
    await notify.notify({ kind: "backup_failed", title: "Backup failed", body: "Nightly backup." });
    await notify.deliverDue();
    expect(rows()[0]).toMatchObject({ attempts: 1, error: "ntfy answered HTTP 503", sentMs: null });

    await notify.deliverDue(); // not due yet
    expect(stub.requests).toHaveLength(1);

    clock.advance(5000);
    await notify.deliverDue();
    expect(rows()[0]).toMatchObject({ attempts: 2, sentMs: null });
    clock.advance(9999);
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(2);
    clock.advance(1);
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(3);
    expect(rows()[0]).toMatchObject({ attempts: 3, error: null, sentMs: clock.now() });
  });

  it("gives up after 10 attempts", async () => {
    stub.respondWith(() => ({ status: 500, body: '{"error":"boom"}' }));
    const notify = outbox();
    await notify.notify({ kind: "go2rtc_crashloop", title: "go2rtc keeps crashing", body: "x" });
    for (let i = 0; i < 15; i++) {
      await notify.deliverDue();
      clock.advance(RETRY_MAX_MS);
    }
    expect(stub.requests).toHaveLength(MAX_ATTEMPTS);
    expect(rows()[0]).toMatchObject({
      attempts: MAX_ATTEMPTS,
      sentMs: null,
      error: "ntfy answered HTTP 500: boom",
    });
  });

  it("does not send the same dedupe key again within 30 min", async () => {
    const notify = outbox();
    const input = {
      kind: "camera_offline" as const,
      cameraId: "fake-1",
      title: "Fake 1 is offline",
      body: "No video.",
      dedupeKey: "camera_offline:fake-1",
    };
    await notify.notify(input);
    await notify.deliverDue();
    clock.advance(29 * 60_000);
    await notify.notify(input);
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(1);
    const second = rows()[1];
    expect(second?.error).toMatch(/^not sent: the same alert went out less than 30 min ago/);
    expect(second?.attempts).toBe(0);

    clock.advance(2 * 60_000); // 31 min after the one that was sent
    await notify.notify(input);
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(2);
    // other keys are independent
    await notify.notify({ ...input, cameraId: "fake-2", dedupeKey: "camera_offline:fake-2" });
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(3);
  });

  it("holds a dedupe key for a custom window", async () => {
    const notify = outbox();
    const input = {
      kind: "long_bark" as const,
      title: "Barking for 3 min on Fake 1",
      body: "since 21:14",
      dedupeKey: "long_bark:7",
      dedupeWindowMs: 24 * 60 * 60_000,
    };
    await notify.notify(input);
    await notify.deliverDue();
    clock.advance(5 * 60 * 60_000);
    await notify.notify(input);
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(1);
    expect(rows()[1]?.error).toMatch(/^not sent: the same alert went out less than 24 h ago/);
    clock.advance(20 * 60 * 60_000);
    await notify.notify(input);
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(2);
  });

  it("stores the alert past the rate limit with SKIP_RATE_LIMITED", async () => {
    const notify = outbox();
    const rateLimit = { max: 6, windowMs: 60 * 60_000 };
    for (let i = 1; i <= 7; i++) {
      await notify.notify({
        kind: "long_bark" as const,
        title: `Barking ${i}`,
        body: "b",
        dedupeKey: `long_bark:${i}`,
        rateLimit,
      });
      await notify.deliverDue();
    }
    expect(stub.requests).toHaveLength(6);
    expect(rows().map((r) => r.error)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      SKIP_RATE_LIMITED,
    ]);
    // other toggle groups are not counted
    await notify.notify({ kind: "unknown_animal", title: "A cat", body: "b", rateLimit });
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(7);
    // the window slides
    clock.advance(61 * 60_000);
    await notify.notify({ kind: "long_bark", title: "Barking 8", body: "b", rateLimit });
    await notify.deliverDue();
    expect(stub.requests).toHaveLength(8);
  });

  it("gates the stats kinds on their own toggles and tags them", async () => {
    expect(toggleFor("stats_anomaly")).toBe("anomalies");
    expect(toggleFor("long_bark")).toBe("longBark");
    expect(toggleFor("unknown_animal")).toBe("unknownAnimal");
    expect(tagsFor("stats_anomaly")).toEqual(["chart_with_upwards_trend"]);
    expect(tagsFor("long_bark")).toEqual(["dog", "loud_sound"]);
    expect(tagsFor("unknown_animal")).toEqual(["eyes"]);
    services.settings.patch({ notify: { longBark: false } });
    const notify = outbox();
    await notify.notify({ kind: "long_bark", title: "t", body: "b" });
    await notify.notify({ kind: "stats_anomaly", title: "t", body: "b" });
    await notify.deliverDue();
    expect(rows().map((r) => r.error)).toEqual([SKIP_DISABLED, null]);
    expect(stub.requests).toHaveLength(1);
  });

  it("stores but does not send kinds turned off in Settings", async () => {
    services.settings.patch({ notify: { cameraOffline: false } });
    const notify = outbox();
    await notify.notify({ kind: "camera_offline", cameraId: "fake-1", title: "t", body: "b" });
    await notify.notify({ kind: "camera_online", cameraId: "fake-1", title: "t", body: "b" });
    await notify.notify({ kind: "backup_failed", title: "Backup failed", body: "b" });
    await notify.deliverDue();
    expect(rows().map((r) => r.error)).toEqual([SKIP_DISABLED, SKIP_DISABLED, null]);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.headers["title"]).toBe("Backup failed");
  });

  it("keeps rows for the UI only when ntfy is not configured", async () => {
    const plain = testServices(dir);
    try {
      const notify = createNotify({ ...plain, clock }, { env: {} });
      await notify.notify({ kind: "disk_low", title: "Disk low", body: "b" });
      await notify.deliverDue();
      expect(plain.db.db.select().from(notifications).all()[0]).toMatchObject({
        error: SKIP_NOT_CONFIGURED,
        attempts: 0,
      });
      await expect(notify.sendTest()).rejects.toMatchObject({
        statusCode: 409,
        code: "ntfy_not_configured",
      });
      expect(plain.db.db.select().from(notifications).all()).toHaveLength(2);
      expect(stub.requests).toHaveLength(0);
    } finally {
      plain.db.sqlite.close();
    }
  });

  it("sendTest sends right away and reports a failed delivery", async () => {
    const notify = outbox();
    await notify.sendTest();
    expect(stub.requests[0]?.headers["title"]).toBe("DoggoDash test");
    expect(rows()[0]).toMatchObject({ kind: "test", attempts: 1, error: null });

    stub.respondWith(() => ({ status: 401, body: '{"code":40101,"error":"unauthorized"}' }));
    const failure = await notify.sendTest().catch((err: unknown) => err);
    expect(failure).toMatchObject({
      statusCode: 502,
      code: "notify_failed",
      message: "ntfy answered HTTP 401: unauthorized",
    });
    expect(JSON.stringify(rows())).not.toContain(TOKEN);
  });

  it("records an unreachable ntfy without its address", async () => {
    const down = await startNtfyStub();
    const url = down.url;
    await down.close();
    const other = testServices(dir, { extraServerYaml: ntfyYaml(url) });
    try {
      const notify = createNotify({ ...other, clock }, { env: {} });
      await notify.notify({ kind: "volume_missing", title: "Volume missing", body: "b" });
      await notify.deliverDue();
      const [row] = other.db.db.select().from(notifications).all();
      expect(row?.error).toBe("ntfy unreachable (ECONNREFUSED)");
      expect(row?.attempts).toBe(1);
    } finally {
      other.db.sqlite.close();
    }
  });

  it("times out a hanging ntfy", async () => {
    const notify = outbox({
      timeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    await notify.notify({ kind: "disk_low", title: "Disk low", body: "b" });
    await notify.deliverDue();
    expect(rows()[0]).toMatchObject({ attempts: 1, error: "ntfy did not answer in time" });
  });

  it("deletes rows older than 90 days", async () => {
    const notify = outbox();
    await notify.notify({ kind: "test", title: "old", body: "b" });
    clock.advance(91 * 24 * 60 * 60_000);
    await notify.notify({ kind: "test", title: "new", body: "b" });
    expect(notify.prune()).toBe(1);
    expect(rows().map((r) => r.title)).toEqual(["new"]);
  });
});

describe("notify routes", () => {
  let dir: string;
  let cleanup: () => void;
  let stub: Awaited<ReturnType<typeof startNtfyStub>>;
  let services: Services;
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    stub = await startNtfyStub();
    services = testServices(dir, {
      extraServerYaml: ntfyYaml(stub.url),
      areas: (core) => ({
        notify: createNotify(core, { env: {} }),
        auth: fakeAuth(core),
      }),
    });
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    await stub.close();
    services.db.sqlite.close();
    cleanup();
  });

  it("POST /api/notify/test answers 204 after ntfy accepted it", async () => {
    const res = await app.inject({ method: "POST", url: "/api/notify/test", ...AUTHED });
    expect(res.statusCode).toBe(204);
    expect(stub.requests).toHaveLength(1);

    stub.respondWith(() => ({ status: 403 }));
    const failed = await app.inject({ method: "POST", url: "/api/notify/test", ...AUTHED });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({
      error: { code: "notify_failed", message: "ntfy answered HTTP 403" },
    });
  });

  it("GET /api/notifications pages newest first", async () => {
    for (let i = 1; i <= 5; i++) {
      await services.notify.notify({ kind: "test", title: `n${i}`, body: "b" });
    }
    const first = await app.inject({ method: "GET", url: "/api/notifications?limit=2", ...AUTHED });
    expect(first.statusCode).toBe(200);
    const page = first.json() as { id: number; title: string }[];
    expect(page.map((n) => n.title)).toEqual(["n5", "n4"]);
    const next = await app.inject({
      method: "GET",
      url: `/api/notifications?limit=10&before=${page[1]?.id}`,
      ...AUTHED,
    });
    expect((next.json() as { title: string }[]).map((n) => n.title)).toEqual(["n3", "n2", "n1"]);
    const bad = await app.inject({ method: "GET", url: "/api/notifications?limit=0", ...AUTHED });
    expect(bad.statusCode).toBe(400);
  });
});
