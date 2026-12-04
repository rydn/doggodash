// Fixture API responses, parsed with the shared schemas so they cannot drift from the contracts.
import {
  type CameraSummary,
  cameraSummarySchema,
  type PtzState,
  ptzStateSchema,
} from "@doggodash/shared/api";

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

export function cameraFixture(overrides: Partial<CameraSummary> = {}): CameraSummary {
  return cameraSummarySchema.parse({
    id: "fake-1",
    name: "Fake 1",
    enabled: true,
    sortOrder: 0,
    status: { state: "online", sinceMs: T0 },
    recording: {
      state: "recording",
      stream: "main",
      runId: "run-1",
      lastSegmentEndMs: T0,
      restarts24h: 0,
      lastError: null,
    },
    streams: [
      {
        kind: "main",
        width: 2880,
        height: 1620,
        fps: 20,
        videoCodec: "h264",
        audioCodec: "pcm_alaw",
        state: "online",
      },
      {
        kind: "sub",
        width: 640,
        height: 360,
        fps: 15,
        videoCodec: "h264",
        audioCodec: "pcm_alaw",
        state: "online",
      },
    ],
    ptz: { available: true, moving: false },
    talkback: { available: false },
    ...overrides,
  });
}

export function ptzStateFixture(overrides: Partial<PtzState> = {}): PtzState {
  return ptzStateSchema.parse({
    position: { pan: 0.1, tilt: -0.2, zoom: 0 },
    moving: false,
    presets: [{ id: 1, name: "Lawn", position: { pan: 0.5, tilt: 0, zoom: 0 } }],
    ...overrides,
  });
}

/** A fetch stub that answers by "METHOD path" and records the calls. */
export function fetchStub(
  routes: Record<string, { status?: number; body?: unknown } | undefined>,
): {
  fetch: typeof fetch;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const stub = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const key = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    const route = routes[key];
    if (!route) {
      return new Response(JSON.stringify({ error: { code: "not_found", message: key } }), {
        status: 404,
      });
    }
    const status = route.status ?? 200;
    const body = status === 204 || route.body === undefined ? null : JSON.stringify(route.body);
    return new Response(body, { status, headers: { "Content-Type": "application/json" } });
  };
  return { fetch: stub as typeof fetch, calls };
}
