import { apiRoutes } from "@doggodash/shared/api";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiRequest, setUnauthorizedHandler } from "../src/api/client.js";
import { applyServerEvent } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import { cameraFixture, fetchStub, ptzStateFixture } from "./fixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthorizedHandler(null);
});

describe("apiRequest", () => {
  it("fills the path, sends the CSRF header and parses the response", async () => {
    const stub = fetchStub({ "GET /api/cameras/fake-1": { body: cameraFixture() } });
    vi.stubGlobal("fetch", stub.fetch);
    const cam = await apiRequest(apiRoutes.cameras.get, { params: { cameraId: "fake-1" } });
    expect(cam.id).toBe("fake-1");
    const call = stub.calls[0];
    expect(call?.url).toBe("/api/cameras/fake-1");
    expect(call?.init.credentials).toBe("same-origin");
    expect(call?.init.headers).toMatchObject({ "X-DoggoDash": "1" });
  });

  it("sends a validated JSON body and accepts 204", async () => {
    const stub = fetchStub({ "POST /api/cameras/fake-1/ptz/move": { status: 204 } });
    vi.stubGlobal("fetch", stub.fetch);
    const res = await apiRequest(apiRoutes.ptz.move, {
      params: { cameraId: "fake-1" },
      body: { pan: 0.5, tilt: -0.25 },
    });
    expect(res).toBeUndefined();
    expect(JSON.parse(String(stub.calls[0]?.init.body))).toEqual({ pan: 0.5, tilt: -0.25 });
    await expect(
      apiRequest(apiRoutes.ptz.move, { params: { cameraId: "fake-1" }, body: { pan: 2, tilt: 0 } }),
    ).rejects.toThrow();
    expect(stub.calls).toHaveLength(1);
  });

  it("appends the query string", async () => {
    const stub = fetchStub({ "GET /api/cameras/fake-1/pose-log": { body: [] } });
    vi.stubGlobal("fetch", stub.fetch);
    await apiRequest(apiRoutes.ptz.poseLog, {
      params: { cameraId: "fake-1" },
      query: { limit: 20 },
    });
    expect(stub.calls[0]?.url).toBe("/api/cameras/fake-1/pose-log?limit=20");
  });

  it("turns error bodies into ApiError and reports 401 on protected routes only", async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    const stub = fetchStub({
      "GET /api/cameras": {
        status: 401,
        body: { error: { code: "unauthorized", message: "Sign in" } },
      },
      "POST /api/auth/login": {
        status: 401,
        body: { error: { code: "bad_credentials", message: "nope" } },
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    const err = await apiRequest(apiRoutes.cameras.list).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, code: "unauthorized", message: "Sign in" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await expect(
      apiRequest(apiRoutes.auth.login, { body: { username: "a", password: "b" } }),
    ).rejects.toMatchObject({ status: 401, code: "bad_credentials" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("rejects a response that does not match the contract", async () => {
    vi.stubGlobal("fetch", fetchStub({ "GET /api/cameras": { body: [{ id: "x" }] } }).fetch);
    await expect(apiRequest(apiRoutes.cameras.list)).rejects.toThrow();
  });
});

describe("applyServerEvent", () => {
  it("writes PTZ moving state into the cache", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.ptz.state("fake-1"), ptzStateFixture());
    applyServerEvent(client, { type: "ptz.moving", cameraId: "fake-1" });
    expect(client.getQueryData<{ moving: boolean }>(queryKeys.ptz.state("fake-1"))?.moving).toBe(
      true,
    );
    applyServerEvent(client, {
      type: "ptz.stopped",
      cameraId: "fake-1",
      position: { pan: 1, tilt: 1, zoom: 0 },
      presetId: null,
    });
    expect(client.getQueryData(queryKeys.ptz.state("fake-1"))).toMatchObject({
      moving: false,
      position: { pan: 1, tilt: 1, zoom: 0 },
    });
  });

  it("invalidates camera queries on status changes", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.cameras.list(), [cameraFixture()]);
    applyServerEvent(client, {
      type: "camera.status",
      cameraId: "fake-1",
      state: "offline",
      sinceMs: 5,
    });
    expect(client.getQueryState(queryKeys.cameras.list())?.isInvalidated).toBe(true);
  });

  it("refreshes the health queries on camera and recorder state changes", () => {
    const client = new QueryClient();
    const streams = [...queryKeys.system.streamHealth(), "fake-1"];
    client.setQueryData(queryKeys.system.status(), {});
    client.setQueryData(streams, []);
    client.setQueryData(queryKeys.system.notifications(), []);
    applyServerEvent(client, {
      type: "camera.status",
      cameraId: "fake-1",
      state: "online",
      sinceMs: 5,
    });
    expect(client.getQueryState(queryKeys.system.status())?.isInvalidated).toBe(true);
    expect(client.getQueryState(streams)?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.system.notifications())?.isInvalidated).toBe(false);
  });
});
