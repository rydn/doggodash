// Caption providers in the web app (docs/summaries-design.md 8.7, task S9): the Off / Local /
// Google Gemini picker, the privacy notice that must be accepted before Gemini (nothing is PATCHed
// before it), the write-only key field, the connection test, the Gemini status and the provider
// label on every caption surface. The key used here is a placeholder, never a real one.
import {
  type CaptionResult,
  defaultVlmSettings,
  type VlmSettings,
  type VlmStatus,
} from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CaptionBlock, FeedCaption } from "../src/components/captions/CaptionBlock.js";
import { captionSourceLabel, PROVIDER_LABELS } from "../src/components/captions/caption-math.js";
import * as searchMath from "../src/pages/events/caption-search-math.js";
import { ModelsCard, vlmRowTitle, vlmSummary } from "../src/pages/health/ModelsCard.js";
import { SettingsPage } from "../src/pages/settings/index.js";
import {
  geminiAlert,
  geminiUsageText,
  pickedProvider,
  VlmFields,
  vlmPatch,
  vlmProblem,
  vlmTestText,
} from "../src/pages/settings/VlmFields.js";
import { settingsFixture } from "./admin-fixtures.js";
import { routerHarness } from "./router-harness.js";

const T0 = Date.UTC(2026, 11, 7, 12);
const KEY = "test-key-not-real";

function statusFixture(overrides: Partial<VlmStatus> = {}): VlmStatus {
  return {
    state: "idle",
    reason: null,
    sinceMs: T0,
    model: { name: "qwen3-vl-2b", sha256: "b".repeat(64) },
    queued: 0,
    done24h: 0,
    failed24h: 0,
    skipped24h: 0,
    latencyP50Ms: null,
    rssBytes: null,
    lastJobMs: null,
    provider: "local",
    localSupported: true,
    gemini: {
      allowed: true,
      keySet: false,
      calls24h: 12,
      cap: 200,
      inputTokens24h: 3400,
      outputTokens24h: 560,
      backoffUntilMs: null,
    },
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}
type Reply = { status: number; body?: unknown } | null;

function stubApi(handler: (method: string, path: string, body: unknown) => Reply): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://app.test");
    const method = init.method ?? "GET";
    const body = init.body === undefined ? null : JSON.parse(String(init.body));
    calls.push({ method, path: url.pathname, body });
    const reply = handler(method, url.pathname, body) ?? {
      status: 404,
      body: { error: { code: "not_found", message: url.pathname } },
    };
    return new Response(reply.status === 204 ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "Content-Type": "application/json" },
    });
  });
  return calls;
}

const writes = (calls: Call[]) =>
  calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path, c.body]);

function renderWith(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{routerHarness(node).element}</QueryClientProvider>);
}

/** VlmFields with its own draft; the latest draft is readable through `latest`. */
function Harness({
  initial,
  latest,
  savedAcknowledged,
}: {
  initial: VlmSettings;
  latest: { v: VlmSettings };
  savedAcknowledged?: boolean;
}) {
  const [value, setValue] = useState(initial);
  latest.v = value;
  return (
    <form>
      <VlmFields
        value={value}
        {...(savedAcknowledged === undefined ? {} : { savedAcknowledged })}
        onChange={(v) => {
          latest.v = v;
          setValue(v);
        }}
      />
    </form>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("provider patch and checks", () => {
  const base = defaultVlmSettings({ localSupported: true });

  it("shows Off unless captions are on", () => {
    expect(pickedProvider(base)).toBe("off");
    expect(pickedProvider({ ...base, enabled: true })).toBe("local");
    expect(pickedProvider({ enabled: true, provider: "off" })).toBe("off");
  });

  it("sends geminiAcknowledge only with gemini after the notice", () => {
    const acked = { ...base.gemini, acknowledgedMs: T0 };
    expect(vlmPatch(base, { ...base, enabled: true, provider: "gemini", gemini: acked })).toEqual({
      enabled: true,
      provider: "gemini",
      geminiAcknowledge: true,
    });
    // Accepted, then switched away before saving: no acknowledgement goes out.
    expect(vlmPatch(base, { ...base, gemini: acked })).toBeNull();
    // Already acknowledged on the server: not sent again.
    const saved = { ...base, gemini: acked };
    expect(vlmPatch(saved, { ...saved, enabled: true, provider: "gemini" })).toEqual({
      enabled: true,
      provider: "gemini",
    });
  });

  it("patches only the Gemini fields that changed", () => {
    const next = {
      ...base,
      digestProse: true,
      gemini: { ...base.gemini, maxCallsPerDay: 50, sendWholeFrames: true },
    };
    expect(vlmPatch(base, next)).toEqual({
      digestProse: true,
      gemini: { maxCallsPerDay: 50, sendWholeFrames: true },
    });
  });

  it("refuses gemini without the notice and bad Gemini values", () => {
    expect(vlmProblem({ ...base, enabled: true, provider: "gemini" })).toMatch(/notice/);
    const acked = { ...base.gemini, acknowledgedMs: T0 };
    expect(vlmProblem({ ...base, provider: "gemini", gemini: acked })).toBeNull();
    expect(vlmProblem({ ...base, gemini: { ...acked, model: "gpt-4" } })).toMatch(/out of range/);
    expect(vlmProblem({ ...base, gemini: { ...acked, maxCallsPerDay: 0 } })).toMatch(
      /out of range/,
    );
  });

  it("describes test results and Gemini status in words", () => {
    expect(
      vlmTestText({
        ok: true,
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        latencyMs: 1200,
        reason: "ok",
      }),
    ).toBe("Works: Gemini · gemini-3.5-flash-lite answered in 1.2 s.");
    expect(
      vlmTestText({
        ok: false,
        provider: "gemini",
        model: "m",
        latencyMs: null,
        reason: "auth_failed",
      }),
    ).toMatch(/refused the API key/);
    const s = statusFixture({ provider: "gemini" });
    expect(geminiUsageText(s.gemini)).toBe(
      "12 of 200 calls in the last 24 h (3400 tokens in, 560 out).",
    );
    expect(geminiAlert({ ...s, state: "auth_failed" }, T0)).toMatch(/refused the API key/);
    expect(geminiAlert({ ...s, state: "daily_cap" }, T0)).toMatch(/daily call limit/);
    expect(
      geminiAlert(
        { ...s, state: "backoff", gemini: { ...s.gemini, backoffUntilMs: T0 + 60_000 } },
        T0,
      ),
    ).toMatch(/Waiting after errors/);
    // Only while Gemini is the active provider.
    expect(geminiAlert({ ...s, provider: "local", state: "auth_failed" }, T0)).toBeNull();
  });
});

describe("provider picker and notice", () => {
  it("opens the notice before Gemini and PATCHes nothing", async () => {
    const calls = stubApi((m, p) =>
      m === "GET" && p === "/api/vlm/status" ? { status: 200, body: statusFixture() } : null,
    );
    const latest = { v: defaultVlmSettings() };
    renderWith(<Harness initial={latest.v} latest={latest} savedAcknowledged={false} />);
    fireEvent.click(await screen.findByRole("radio", { name: "Google Gemini" }));
    const dialog = await screen.findByRole("dialog", { name: /Send frames to Google Gemini/ });
    const text = dialog.textContent ?? "";
    expect(text).toMatch(/Frames are sent to Google/);
    expect(text).toMatch(/free-tier API key Google may use/);
    expect(text).toMatch(/paid-tier .* it does not/);
    expect(text).toMatch(/Held-out spans are never sent/);
    expect(text).toMatch(/At most 200 calls in 24 hours/);
    expect(latest.v.provider).toBe("off");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(latest.v.provider).toBe("off");
    expect(latest.v.gemini.acknowledgedMs).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Google Gemini" }));
    fireEvent.click(await screen.findByRole("button", { name: "I understand, use Gemini" }));
    expect(latest.v.provider).toBe("gemini");
    expect(latest.v.enabled).toBe(true);
    expect(latest.v.gemini.acknowledgedMs).not.toBeNull();
    expect(await screen.findByRole("region", { name: "Google Gemini" })).toBeTruthy();
    // Accepted in the draft only: the server would refuse a test (409) until the form is saved.
    const test = screen.getByRole("button", { name: "Test connection" }) as HTMLButtonElement;
    expect(test.disabled).toBe(true);
    expect(screen.getByText("Save the settings first to test Google Gemini.")).toBeTruthy();
    expect(writes(calls)).toEqual([]);
  });

  it("warns about Local where it is unsupported but keeps it selectable; disables forbidden Gemini", async () => {
    stubApi((m, p) =>
      m === "GET" && p === "/api/vlm/status"
        ? {
            status: 200,
            body: statusFixture({
              provider: "off",
              localSupported: false,
              gemini: { ...statusFixture().gemini, allowed: false },
            }),
          }
        : null,
    );
    const latest = { v: defaultVlmSettings() };
    renderWith(<Harness initial={latest.v} latest={latest} />);
    await waitFor(() =>
      expect(
        (screen.getByRole("radio", { name: "Google Gemini" }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    expect((screen.getByRole("radio", { name: "Local" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(screen.getByText(/Local is not supported on this machine/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Local" }));
    expect(latest.v.enabled).toBe(true);
    expect(latest.v.provider).toBe("local");
    expect(screen.getByText(/Google Gemini is turned off on this host/)).toBeTruthy();
  });

  it("saves the acknowledgement with the settings form", async () => {
    const saved = {
      ...defaultVlmSettings(),
      enabled: true,
      provider: "gemini" as const,
      gemini: { ...defaultVlmSettings().gemini, acknowledgedMs: T0 },
    };
    const calls = stubApi((m, p) => {
      if (p === "/api/settings" && m === "GET") return { status: 200, body: settingsFixture() };
      if (p === "/api/vlm/status") return { status: 200, body: statusFixture({ provider: "off" }) };
      if (p === "/api/vlm/settings" && m === "PATCH") return { status: 200, body: saved };
      return null;
    });
    renderWith(<SettingsPage />);
    const section = await screen.findByRole("region", { name: "Auto caption settings" });
    fireEvent.click(within(section).getByRole("radio", { name: "Google Gemini" }));
    fireEvent.click(await screen.findByRole("button", { name: "I understand, use Gemini" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(writes(calls)).toEqual([
        [
          "PATCH",
          "/api/vlm/settings",
          { enabled: true, provider: "gemini", geminiAcknowledge: true },
        ],
      ]),
    );
  });
});

describe("Gemini key, test and status", () => {
  const acked: VlmSettings = {
    ...defaultVlmSettings(),
    enabled: true,
    provider: "gemini",
    gemini: { ...defaultVlmSettings().gemini, acknowledgedMs: T0 },
  };

  it("writes the key once, clears the input and never shows or logs it", async () => {
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    let keySet = false;
    const calls = stubApi((m, p) => {
      if (p === "/api/vlm/status") {
        return {
          status: 200,
          body: statusFixture({
            provider: "gemini",
            gemini: { ...statusFixture().gemini, keySet },
          }),
        };
      }
      if (p === "/api/vlm/gemini-key" && m === "PUT") {
        keySet = true;
        return { status: 204 };
      }
      if (p === "/api/vlm/gemini-key" && m === "DELETE") {
        keySet = false;
        return { status: 204 };
      }
      return null;
    });
    const latest = { v: acked };
    renderWith(<Harness initial={acked} latest={latest} />);
    expect(await screen.findByText("Not set")).toBeTruthy();
    const input = screen.getByLabelText("Gemini API key") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() =>
      expect(writes(calls)).toEqual([["PUT", "/api/vlm/gemini-key", { key: KEY }]]),
    );
    expect(input.value).toBe("");
    expect(await screen.findByText("Key set")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(JSON.stringify(latest.v)).not.toContain(KEY);

    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    await waitFor(() => expect(writes(calls)[1]).toEqual(["DELETE", "/api/vlm/gemini-key", null]));
    expect(await screen.findByText("Not set")).toBeTruthy();
    for (const spy of [log, error]) {
      for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(KEY);
    }
  });

  it("refuses a key with spaces without sending or echoing it", async () => {
    const calls = stubApi((m, p) =>
      m === "GET" && p === "/api/vlm/status" ? { status: 200, body: statusFixture() } : null,
    );
    renderWith(<Harness initial={acked} latest={{ v: acked }} />);
    const input = (await screen.findByLabelText("Gemini API key")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "not a key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByText(/not a valid key/)).toBeTruthy();
    expect(writes(calls)).toEqual([]);
    expect(document.body.textContent).not.toContain("not a key");
  });

  it("tests the chosen provider and shows the result", async () => {
    const calls = stubApi((m, p) => {
      if (p === "/api/vlm/status")
        return { status: 200, body: statusFixture({ provider: "gemini" }) };
      if (p === "/api/vlm/test" && m === "POST") {
        return {
          status: 200,
          body: {
            ok: false,
            provider: "gemini",
            model: "gemini-3.5-flash-lite",
            latencyMs: null,
            reason: "no_key",
          },
        };
      }
      return null;
    });
    renderWith(<Harness initial={acked} latest={{ v: acked }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("No Gemini API key is set.")).toBeTruthy();
    expect(writes(calls)).toEqual([["POST", "/api/vlm/test", { provider: "gemini" }]]);
  });

  it("shows the calls against the cap and a refused key clearly", async () => {
    stubApi((m, p) =>
      m === "GET" && p === "/api/vlm/status"
        ? { status: 200, body: statusFixture({ provider: "gemini", state: "auth_failed" }) }
        : null,
    );
    renderWith(<Harness initial={acked} latest={{ v: acked }} />);
    expect(await screen.findByText(/12 of 200 calls in the last 24 h/)).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toMatch(/refused the API key/);
  });
});

describe("provider labels", () => {
  const caption: NonNullable<CaptionResult["caption"]> = {
    id: 4,
    text: "A dog digs by the fence.",
    model: "gemini-3.5-flash-lite",
    createdMs: T0,
    provider: "gemini",
    subjectKind: "track",
    subjectId: 7,
    cameraId: "fake-1",
    startMs: T0,
    endMs: T0 + 10_000,
    behaviours: { eating: 0, digging: 0.9, toileting: 0, drinking: 0, playing: 0, sleeping: 0 },
    dogsVisible: 1,
    modelSha256: null,
    promptVersion: 1,
    latencyMs: 900,
  };

  it("labels provider and model, and S6's import still works", () => {
    expect(captionSourceLabel({ provider: "local", model: "qwen3-vl-2b" })).toBe(
      "Local · qwen3-vl-2b",
    );
    expect(searchMath.captionSourceLabel).toBe(captionSourceLabel);
    expect(searchMath.PROVIDER_LABELS).toBe(PROVIDER_LABELS);
  });

  it("names the provider in the caption block and the feed line", async () => {
    stubApi((_m, p) =>
      p === "/api/captions" ? { status: 200, body: { caption, job: null } } : null,
    );
    renderWith(
      <>
        <CaptionBlock kind="track" id={7} blind={false} />
        <FeedCaption
          blind={false}
          known={{ text: "Feed caption.", provider: "local", model: "qwen3-vl-2b" }}
        />
      </>,
    );
    expect(await screen.findByText(/Written by Gemini · gemini-3\.5-flash-lite/)).toBeTruthy();
    expect(screen.getByText("Feed caption.")).toBeTruthy();
    expect(screen.getByText(/· Local · qwen3-vl-2b/)).toBeTruthy();
  });

  it("names the provider and Gemini calls on the health row", async () => {
    const s = statusFixture({
      provider: "gemini",
      model: { name: "gemini-3.5-flash-lite", sha256: null },
    });
    expect(vlmRowTitle(s)).toBe("Auto captions · Gemini");
    expect(vlmRowTitle(statusFixture({ provider: "off" }))).toBe("Auto captions · off");
    expect(vlmSummary(s)).toMatch(
      /Gemini · gemini-3\.5-flash-lite, 12 of 200 Gemini calls in 24 h/,
    );
    stubApi((_m, p) => (p === "/api/vlm/status" ? { status: 200, body: s } : null));
    renderWith(<ModelsCard />);
    expect(await screen.findByText("Auto captions · Gemini")).toBeTruthy();
  });
});
