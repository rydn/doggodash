import { get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { parseServerEvent } from "@doggodash/shared";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { EventBus } from "../../src/http/events.js";
import { registerEventStream } from "../../src/http/sse.js";
import { zodSerializerCompiler, zodValidatorCompiler } from "../../src/http/zod.js";

describe("GET /api/events", () => {
  it("streams bus events as SSE with keepalives and ends on close", async () => {
    const bus = new EventBus();
    const app = Fastify();
    app.setValidatorCompiler(zodValidatorCompiler);
    app.setSerializerCompiler(zodSerializerCompiler);
    registerEventStream(app, bus, 50);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;

    const res = await new Promise<IncomingMessage>((resolve) =>
      get({ host: "127.0.0.1", port, path: "/api/events" }, resolve),
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    res.setEncoding("utf8");
    let text = "";
    res.on("data", (chunk: string) => {
      text += chunk;
    });
    const ended = new Promise<void>((resolve) => res.on("end", resolve));

    await new Promise((r) => setTimeout(r, 20));
    expect(bus.listenerCount).toBe(1);
    bus.emit({ type: "storage.updated" });
    bus.emit({ type: "ptz.moving", cameraId: "fake-1" });
    await new Promise((r) => setTimeout(r, 120));

    await app.close();
    await ended;
    expect(bus.listenerCount).toBe(0);
    expect(text).toContain(": keepalive");
    const events = text
      .split("\n\n")
      .filter((f) => f.startsWith("data: "))
      .map((f) => parseServerEvent(f.slice("data: ".length)));
    expect(events).toEqual([
      { type: "storage.updated" },
      { type: "ptz.moving", cameraId: "fake-1" },
    ]);
  });
});
