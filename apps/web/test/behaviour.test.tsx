// Phase 6 web (T11): the behaviour review queue (blind held-out windows, ordered undo, guarded
// shortcuts), captions in drawers and feed rows (blind in held-out spans, never hiding anything),
// the timeline's behaviour lane math, the health card and the settings fields.
import {
  type BehaviourReviewItem,
  type BehaviourSegment,
  type BehaviourStatus,
  type CaptionResult,
  defaultBehaviourSettings,
  defaultVlmSettings,
  type VlmStatus,
} from "@doggodash/shared/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CaptionBlock, FeedCaption } from "../src/components/captions/CaptionBlock.js";
import { captionJobText, isTrackCaptionBlind } from "../src/components/captions/caption-math.js";
import { clearToasts, ToastHost } from "../src/components/ui/index.js";
import {
  behaviourQueueReducer,
  boxOnStage,
  choiceForKey,
  initialBehaviourQueue,
  labelFor,
  reviewLimit,
  topScore,
  windowKey,
} from "../src/pages/behaviour/behaviour-queue.js";
import { BehaviourPage, BehaviourQueuePage } from "../src/pages/behaviour/index.js";
import { ModelsCard } from "../src/pages/health/ModelsCard.js";
import { behaviourPatch, behaviourProblem } from "../src/pages/settings/BehaviourFields.js";
import { SettingsPage, settingsPatch } from "../src/pages/settings/index.js";
import { vlmPatch, vlmProblem } from "../src/pages/settings/VlmFields.js";
import {
  behaviourBlockAt,
  behaviourBlockLabel,
  behaviourBlocks,
  behavioursPresent,
} from "../src/pages/timeline/timeline-behaviour-math.js";
import { FIXTURE_T0, settingsFixture } from "./admin-fixtures.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { cameraFixture } from "./fixtures.js";
import { routerHarness } from "./router-harness.js";

vi.mock("../src/pages/timeline/PlaybackPlayer.js", () => ({
  PlaybackPlayer: (props: { paused: boolean; bounds: { startMs: number; endMs: number } }) => (
    <video
      data-testid="player"
      data-paused={String(props.paused)}
      data-bounds={`${props.bounds.startMs}-${props.bounds.endMs}`}
    >
      <track kind="captions" />
    </video>
  ),
}));

beforeAll(() => {
  window.scrollTo = () => undefined;
});

afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

const T0 = FIXTURE_T0;

function item(overrides: Partial<BehaviourReviewItem> = {}): BehaviourReviewItem {
  return {
    trackId: 7,
    cameraId: "fake-1",
    startMs: T0,
    endMs: T0 + 4_000,
    box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
    reason: "uncertain",
    blind: false,
    scores: { eating: 0.62, digging: 0.2, toileting: 0.1, other: 0.08 },
    caption: "Dog sniffing the bowl near the door.",
    dogId: 1,
    ...overrides,
  };
}

const blindItem = (overrides: Partial<BehaviourReviewItem> = {}) =>
  item({
    trackId: 8,
    startMs: T0 + 60_000,
    endMs: T0 + 64_000,
    reason: "random",
    blind: true,
    scores: null,
    caption: null,
    dogId: null,
    ...overrides,
  });

function statusFixture(overrides: Partial<BehaviourStatus> = {}): BehaviourStatus {
  return {
    state: "ready",
    reason: null,
    head: {
      sha256: "a".repeat(64),
      classes: ["eating", "digging", "toileting", "other"],
      windowSteps: 8,
      trainedOn: "2026-12-06",
    },
    windowsPerMin: 3.5,
    backlog: 4,
    samples24h: 1200,
    ...overrides,
  };
}

function vlmStatusFixture(overrides: Partial<VlmStatus> = {}): VlmStatus {
  return {
    state: "idle",
    reason: null,
    sinceMs: T0,
    model: { name: "qwen3-vl-2b", sha256: "b".repeat(64) },
    queued: 2,
    done24h: 10,
    failed24h: 1,
    skipped24h: 3,
    latencyP50Ms: 2400,
    rssBytes: 1.5e9,
    lastJobMs: T0,
    provider: "local",
    localSupported: true,
    gemini: {
      allowed: true,
      keySet: false,
      calls24h: 0,
      cap: 200,
      inputTokens24h: 0,
      outputTokens24h: 0,
      backoffUntilMs: null,
    },
    ...overrides,
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

type Handler = (
  method: string,
  url: URL,
  body: unknown,
) => { status: number; body?: unknown } | null;

function stubApi(handler: Handler): Call[] {
  const calls: Call[] = [];
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://app.test");
    const method = init.method ?? "GET";
    const body = JSON.parse(String(init.body ?? "null"));
    calls.push({ method, url: url.pathname + url.search, body });
    const path = url.pathname;
    const reply =
      handler(method, url, body) ??
      (path === "/api/dogs"
        ? { status: 200, body: { dogs: [DOG_A, DOG_B] } }
        : path === "/api/cameras"
          ? { status: 200, body: [cameraFixture({ name: "Garden" })] }
          : /^\/api\/recordings\/[^/]+\/timeline$/.test(path)
            ? { status: 200, body: { segments: [], gaps: [] } }
            : { status: 404, body: { error: { code: "not_found", message: path } } });
    return new Response(reply.status === 204 ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "Content-Type": "application/json" },
    });
  };
  vi.stubGlobal("fetch", fetch);
  return calls;
}

const writes = (calls: Call[]) =>
  calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body]);

function renderWith(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const harness = routerHarness(
    <>
      {node}
      <ToastHost />
    </>,
  );
  render(<QueryClientProvider client={client}>{harness.element}</QueryClientProvider>);
  return harness;
}

/** The review API: the queue (labelled windows leave it), labels and status. */
function reviewApi(initial: BehaviourReviewItem[]) {
  const labelled = new Set<string>();
  let nextId = 300;
  return stubApi((method, url, body) => {
    const path = url.pathname;
    if (path === "/api/behaviour/status") return { status: 200, body: statusFixture() };
    if (path === "/api/behaviour/review") {
      const items = initial.filter((i) => !labelled.has(windowKey(i)));
      return { status: 200, body: { items, remaining: 0 } };
    }
    if (path === "/api/behaviour/labels" && method === "POST") {
      const b = body as { trackId: number; startMs: number };
      labelled.add(`${b.trackId}:${b.startMs}`);
      return {
        status: 201,
        body: { id: nextId++, source: "user", createdMs: T0, updatedMs: T0, ...b },
      };
    }
    if (/^\/api\/behaviour\/labels\/\d+$/.test(path) && method === "DELETE") {
      return { status: 204 };
    }
    return null;
  });
}

describe("behaviour queue state", () => {
  it("acts, undoes and restores failed windows at the front", () => {
    let s = behaviourQueueReducer(initialBehaviourQueue(), {
      type: "load",
      items: [item(), blindItem()],
      remaining: 3,
    });
    expect(s.items.map(windowKey)).toEqual([`7:${T0}`, `8:${T0 + 60_000}`]);
    s = behaviourQueueReducer(s, { type: "act", choice: "eating" });
    expect(s.labelled).toBe(1);
    // A reload never brings a handled window back.
    s = behaviourQueueReducer(s, { type: "load", items: [item(), blindItem()], remaining: 2 });
    expect(s.items).toHaveLength(1);
    s = behaviourQueueReducer(s, { type: "act", choice: "skip" });
    expect(s.labelled).toBe(1);
    expect(reviewLimit(s, 20)).toBe(21);
    s = behaviourQueueReducer(s, { type: "fail", key: `7:${T0}` });
    expect(s.items.map(windowKey)).toEqual([`7:${T0}`]);
    expect(s.labelled).toBe(0);
    s = behaviourQueueReducer(s, { type: "undo" });
    expect(s.items.map(windowKey)).toEqual([`8:${T0 + 60_000}`, `7:${T0}`]);
  });

  it("builds label bodies, keys and the blind-safe guess", () => {
    expect(labelFor(item(), "skip")).toBeNull();
    expect(labelFor(item(), "not_visible")).toEqual({
      cameraId: "fake-1",
      trackId: 7,
      startMs: T0,
      endMs: T0 + 4_000,
      label: "not_visible",
    });
    expect(choiceForKey("1")).toBe("eating");
    expect(choiceForKey("5")).toBe("not_visible");
    expect(choiceForKey("6")).toBeNull();
    expect(choiceForKey("s")).toBe("skip");
    expect(choiceForKey("Z")).toBe("undo");
    expect(choiceForKey(" ")).toBe("play");
    expect(topScore(item())).toEqual({ kind: "eating", score: 0.62 });
    // Blind windows never show a guess, even if scores were present.
    expect(topScore(item({ blind: true }))).toBeNull();
  });
});

describe("BehaviourQueuePage", () => {
  it("labels a window, then undoes it from the toast with a DELETE after the POST", async () => {
    const calls = reviewApi([item(), blindItem()]);
    renderWith(<BehaviourQueuePage />);
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Model unsure")).toBeTruthy();
    expect(within(card).getByText("Model: eating 62 %")).toBeTruthy();
    expect(within(card).getByText("Dog sniffing the bowl near the door.")).toBeTruthy();
    expect(await within(card).findByText("Looks like Dog A")).toBeTruthy();
    expect(screen.getByTestId("player").dataset["bounds"]).toBe(`${T0}-${T0 + 4_000}`);

    const answers = screen.getByRole("group", { name: "Answer" });
    fireEvent.click(within(answers).getByRole("button", { name: "Eating" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual([
      "POST",
      "/api/behaviour/labels",
      { cameraId: "fake-1", trackId: 7, startMs: T0, endMs: T0 + 4_000, label: "eating" },
    ]);

    const status = screen.getByRole("status");
    expect(within(status).getByText("Labelled eating")).toBeTruthy();
    fireEvent.click(within(status).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toEqual(["DELETE", "/api/behaviour/labels/300", null]);
    expect(await screen.findByText("Model unsure")).toBeTruthy();
  });

  it("shows held-out windows blind: no guess, caption or dog", async () => {
    // A blind window with leftover fields must still show nothing of them.
    reviewApi([blindItem({ caption: "Dog digging", dogId: 1 })]);
    renderWith(<BehaviourQueuePage />);
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Blind review")).toBeTruthy();
    expect(within(card).queryByText(/Model:/)).toBeNull();
    expect(within(card).queryByText("Dog digging")).toBeNull();
    expect(within(card).queryByText(/Looks like/)).toBeNull();
    expect(within(card).getByRole("link", { name: "Dog track" }).getAttribute("href")).toContain(
      "blind=true",
    );
  });

  it("draws the dog box inside the video's real frame, not a fixed 16:9 one", async () => {
    // box x 0.1 w 0.3, y 0.2 h 0.4 on a 4:3 camera (2560x1920) in the 16:9 stage: the video is
    // pillarboxed to 75 % of the width with 12.5 % bars, so x lands at 12.5 + 7.5 = 20 %.
    reviewApi([item()]);
    renderWith(<BehaviourQueuePage />);
    const card = await screen.findByRole("article");
    const box = card.querySelector<HTMLElement>("[data-dog-box]");
    expect(box?.style.left).toBe("10%");
    const video = screen.getByTestId("player");
    Object.defineProperty(video, "videoWidth", { value: 2560 });
    Object.defineProperty(video, "videoHeight", { value: 1920 });
    fireEvent(video, new Event("loadedmetadata"));
    await waitFor(() => expect(box?.style.left).toBe("20%"));
    expect(parseFloat(box?.style.width ?? "")).toBeCloseTo(22.5);
    expect(box?.style.top).toBe("20%");
    expect(box?.style.height).toBe("40%");
  });

  it("places a box on letterboxed and unknown frames", () => {
    const b = { x: 0.5, y: 0.5, w: 0.2, h: 0.2 };
    const near = (r: Record<string, number>, want: Record<string, number>) => {
      for (const [k, v] of Object.entries(want)) expect(r[k]).toBeCloseTo(v);
    };
    // Unknown aspect (metadata not loaded) and 16:9: the frame fills the stage.
    near(boxOnStage(b, null), { left: 0.5, top: 0.5, width: 0.2, height: 0.2 });
    near(boxOnStage(b, 16 / 9), { left: 0.5, top: 0.5, width: 0.2, height: 0.2 });
    // 4:3 pillarboxed: 75 % wide, 12.5 % bars.
    near(boxOnStage(b, 4 / 3), { left: 0.125 + 0.375, top: 0.5, width: 0.15, height: 0.2 });
    // 32:9 letterboxed: 50 % tall, 25 % bars.
    near(boxOnStage(b, 32 / 9), { left: 0.5, top: 0.25 + 0.25, width: 0.2, height: 0.1 });
  });

  it("takes key shortcuts, but not behind an open dialog", async () => {
    const calls = reviewApi([item(), blindItem()]);
    renderWith(<BehaviourQueuePage />);
    await screen.findByRole("article");

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    fireEvent.keyDown(window, { key: "2" });
    dialog.remove();
    expect(writes(calls)).toHaveLength(0);

    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ label: "digging" });
    expect(await screen.findByText("Blind review")).toBeTruthy();
    fireEvent.keyDown(window, { key: "s" });
    expect(await screen.findByText("All caught up")).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("BehaviourPage", () => {
  it("shows the model state and the held-out evaluation", async () => {
    stubApi((_m, url) => {
      if (url.pathname === "/api/behaviour/status") return { status: 200, body: statusFixture() };
      if (url.pathname === "/api/behaviour/evaluation") {
        return {
          status: 200,
          body: {
            headSha: "a".repeat(64),
            computedMs: T0,
            spans: 2,
            windows: 40,
            classes: [
              { kind: "eating", precision: 0.9, recall: 0.75, f1: 0.818, support: 12 },
              { kind: "digging", precision: null, recall: null, f1: null, support: 0 },
            ],
          },
        };
      }
      return null;
    });
    renderWith(<BehaviourPage />);
    expect(await screen.findByText("Scoring")).toBeTruthy();
    const table = await screen.findByRole("table", { name: "Behaviour evaluation" });
    const eating = within(table).getByRole("row", { name: /Eating/ });
    expect(within(eating).getByText("0.82")).toBeTruthy();
    expect(within(table).getByRole("row", { name: /Toileting/ }).textContent).toContain("-");
    expect(screen.getByRole("link", { name: /Review behaviour/ }).getAttribute("href")).toBe(
      "/behaviour/review",
    );
  });
});

describe("captions", () => {
  const result = (overrides: Partial<CaptionResult> = {}): CaptionResult => ({
    caption: {
      id: 4,
      text: "A dog digs by the fence.",
      model: "qwen3-vl-2b",
      createdMs: T0,
      provider: "local",
      subjectKind: "track",
      subjectId: 7,
      cameraId: "fake-1",
      startMs: T0,
      endMs: T0 + 10_000,
      behaviours: {
        eating: 0,
        digging: 0.9,
        toileting: 0,
        drinking: 0,
        playing: 0,
        sleeping: 0,
      },
      dogsVisible: 1,
      modelSha256: "c".repeat(64),
      promptVersion: 1,
      latencyMs: 2000,
    },
    job: null,
    ...overrides,
  });

  it("blinds tracks overlapping a held-out span and while spans load", () => {
    const span = { cameraId: null, startMs: T0, endMs: T0 + 3_600_000, heldOut: true };
    const track = { cameraId: "fake-1", startMs: T0 - 5_000, endMs: T0 + 1_000 };
    expect(isTrackCaptionBlind(track, undefined)).toBe(true);
    expect(isTrackCaptionBlind(track, [span])).toBe(true);
    expect(isTrackCaptionBlind({ ...track, endMs: T0 - 1 }, [span])).toBe(false);
    expect(isTrackCaptionBlind(track, [{ ...span, heldOut: false }])).toBe(false);
    expect(isTrackCaptionBlind(track, [{ ...span, cameraId: "fake-2" }])).toBe(false);
    // An open track runs on into a later span.
    expect(isTrackCaptionBlind({ ...track, endMs: null }, [span])).toBe(true);
  });

  it("describes pending, failed and missing captions", () => {
    expect(captionJobText(result())).toBeNull();
    expect(captionJobText(result({ caption: null }))).toBe("No caption.");
    const job = {
      id: 1,
      subjectKind: "track" as const,
      subjectId: 7,
      cameraId: "fake-1",
      startMs: T0,
      endMs: T0 + 1,
      state: "failed" as const,
      reason: "timeout",
      attempts: 2,
      enqueuedMs: T0,
      startedMs: T0,
      finishedMs: T0,
      provider: "local" as const,
    };
    expect(captionJobText(result({ caption: null, job }))).toBe("No caption: it failed (timeout).");
    expect(captionJobText(result({ job: { ...job, state: "queued" } }))).toBe(
      "A new caption is queued.",
    );
  });

  it("shows the caption with its note and queues a regenerate", async () => {
    let job: CaptionResult["job"] = null;
    const calls = stubApi((method, url) => {
      if (url.pathname === "/api/captions" && method === "GET") {
        return { status: 200, body: result({ job }) };
      }
      if (url.pathname === "/api/captions/regenerate") {
        job = {
          id: 9,
          subjectKind: "track",
          subjectId: 7,
          cameraId: "fake-1",
          startMs: T0,
          endMs: T0 + 10_000,
          state: "queued",
          reason: null,
          attempts: 0,
          enqueuedMs: T0,
          startedMs: null,
          finishedMs: null,
          provider: null,
        };
        return { status: 202, body: job };
      }
      return null;
    });
    renderWith(<CaptionBlock kind="track" id={7} blind={false} />);
    expect(await screen.findByText("A dog digs by the fence.")).toBeTruthy();
    expect(screen.getByText(/can be wrong/)).toBeTruthy();
    expect(calls[0]?.url).toBe("/api/captions?subject=track%3A7");
    fireEvent.click(screen.getByRole("button", { name: "Regenerate caption" }));
    await waitFor(() =>
      expect(writes(calls)).toEqual([
        ["POST", "/api/captions/regenerate", { subjectKind: "track", subjectId: 7 }],
      ]),
    );
    expect(await screen.findByText("A new caption is queued.")).toBeTruthy();
  });

  it("never fetches or shows a blind caption", async () => {
    const calls = stubApi(() => ({ status: 200, body: result() }));
    renderWith(
      <>
        <CaptionBlock kind="bark" id={3} blind />
        <ul>
          <li>
            <FeedCaption blind known={{ text: "A dog digs by the fence." }} />
          </li>
        </ul>
      </>,
    );
    expect(await screen.findByText(/Hidden: this is in a held-out span/)).toBeTruthy();
    expect(screen.queryByText("A dog digs by the fence.")).toBeNull();
    expect(calls.filter((c) => c.url.startsWith("/api/captions"))).toHaveLength(0);
  });

  it("puts the embedded caption in a feed row and never fetches one", async () => {
    const calls = stubApi((_m, url) =>
      url.pathname === "/api/captions" ? { status: 200, body: result() } : null,
    );
    renderWith(
      <ul>
        <li>
          <FeedCaption blind={false} known={{ text: "A dog digs by the fence." }} />
        </li>
        <li data-testid="none">
          <FeedCaption blind={false} known={null} />
        </li>
        <li data-testid="absent">
          <FeedCaption blind={false} known={undefined} />
        </li>
      </ul>,
    );
    expect(await screen.findByText("A dog digs by the fence.")).toBeTruthy();
    expect(screen.getByTestId("none").textContent).toBe("");
    expect(screen.getByTestId("absent").textContent).toBe("");
    expect(calls.filter((c) => c.url.startsWith("/api/captions"))).toHaveLength(0);
  });
});

describe("timeline behaviour lane", () => {
  const seg = (overrides: Partial<BehaviourSegment>): BehaviourSegment => ({
    id: 1,
    trackId: 7,
    cameraId: "fake-1",
    dogId: 1,
    kind: "eating",
    startMs: T0,
    endMs: T0 + 60_000,
    confidence: 0.8,
    ...overrides,
  });
  const view = { startMs: T0, endMs: T0 + 3_600_000 };

  it("draws, merges and labels blocks per kind", () => {
    const segments = [
      seg({ id: 1 }),
      seg({ id: 2, startMs: T0 + 61_000, endMs: T0 + 90_000, dogId: 2 }),
      seg({ id: 3, kind: "digging", startMs: T0 + 1_800_000, endMs: T0 + 1_860_000 }),
    ];
    const blocks = behaviourBlocks(segments, view, 600);
    expect(blocks.map((b) => [b.kind, b.segmentIds])).toEqual([
      ["eating", [1, 2]],
      ["digging", [3]],
    ]);
    const eating = blocks[0];
    if (!eating) throw new Error("no block");
    const name = (id: number) => [DOG_A, DOG_B].find((d) => d.id === id)?.name;
    expect(behaviourBlockLabel(eating, "12:00", name)).toBe(
      "Eating from 12:00 (Dog A, Dog B) (+1 more)",
    );
    expect(behaviourBlockAt(blocks, 300)?.kind).toBe("digging");
    expect(behaviourBlockAt(blocks, 200)).toBeNull();
    expect(behavioursPresent(segments)).toEqual(["eating", "digging"]);
    expect(behaviourBlocks(segments, view, 0)).toEqual([]);
  });
});

describe("ModelsCard", () => {
  it("shows the behaviour and VLM rows", async () => {
    stubApi((_m, url) => {
      if (url.pathname === "/api/behaviour/status") {
        return { status: 200, body: statusFixture({ state: "no_head", head: null }) };
      }
      if (url.pathname === "/api/vlm/status") return { status: 200, body: vlmStatusFixture() };
      return null;
    });
    renderWith(<ModelsCard />);
    expect(await screen.findByText("no behaviour model installed")).toBeTruthy();
    expect(await screen.findByText("idle (starts on demand)")).toBeTruthy();
    expect(screen.getByText(/2 queued, 10 done, 1 failed, 3 skipped in 24 h/)).toBeTruthy();
    expect(screen.getByText(/median 2\.4 s/)).toBeTruthy();
  });
});

describe("behaviour and caption settings", () => {
  it("patches only what changed and checks the ranges", () => {
    const b = defaultBehaviourSettings();
    expect(behaviourPatch(b, { ...b })).toBeNull();
    expect(behaviourPatch(b, { ...b, enterScore: 0.8 })).toEqual({ enterScore: 0.8 });
    expect(behaviourProblem({ ...b, leaveScore: 0.9 })).toMatch(/end score/);
    expect(behaviourProblem({ ...b, sampleHz: Number.NaN })).toMatch(/out of range/);
    const current = settingsFixture();
    const next = {
      ...current,
      analytics: { ...current.analytics, behaviour: { ...b, enterWindows: 3 } },
    };
    expect(settingsPatch(current, next)).toEqual({ analytics: { behaviour: { enterWindows: 3 } } });

    const v = defaultVlmSettings();
    expect(vlmPatch(v, { ...v })).toBeNull();
    expect(vlmPatch(v, { ...v, enabled: true, maxJobsPerHour: 5 })).toEqual({
      enabled: true,
      maxJobsPerHour: 5,
    });
    expect(vlmProblem({ ...v, weakLabelMinScore: 0.2 })).toMatch(/out of range/);
    // The VLM settings never go through PATCH /api/settings.
    expect(settingsPatch(current, { ...current, vlm: { ...v, enabled: true } })).toBeNull();
  });

  it("saves the VLM settings through their own route", async () => {
    const saved = { ...defaultVlmSettings(), enabled: true, provider: "local" as const };
    const calls = stubApi((method, url) => {
      if (url.pathname === "/api/settings" && method === "GET") {
        return { status: 200, body: settingsFixture() };
      }
      if (url.pathname === "/api/storage/retention") {
        return {
          status: 200,
          body: {
            settings: {
              default: { continuousDays: 14, mode: "all", modeDays: 14 },
              cameras: {},
              activeClasses: ["person", "dog", "cat"],
            },
            custom: false,
            retentionDays: 14,
            eventRetentionDays: 90,
            protectBarkFootage: true,
          },
        };
      }
      if (url.pathname === "/api/vlm/settings" && method === "PATCH") {
        return { status: 200, body: saved };
      }
      return null;
    });
    renderWith(<SettingsPage />);
    const section = await screen.findByRole("region", { name: "Auto caption settings" });
    fireEvent.click(within(section).getByRole("radio", { name: "Local" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(writes(calls)).toEqual([
        ["PATCH", "/api/vlm/settings", { enabled: true, provider: "local" }],
      ]),
    );
    expect(await screen.findByText("Saved.")).toBeTruthy();
  });
});
