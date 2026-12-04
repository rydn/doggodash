// Labelling page (keyboard labelling, spans, evaluation, export) and the timeline's bark lane,
// with fixture responses; the players are replaced.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioLabelPage } from "../src/pages/audio-label/index.js";
import type { LabelSearch } from "../src/pages/audio-label/label-math.js";
import { TimelinePage } from "../src/pages/timeline/index.js";
import { localDayBounds } from "../src/pages/timeline/timeline-math.js";
import { cameraFixture, fetchStub } from "./fixtures.js";
import {
  audioLabelFixture,
  audioMarkersFixture,
  episodeMarker,
  evaluationFixture,
  HOUR_END,
  HOUR_START,
  LABEL_DAY,
  LABEL_HOUR,
  labelSpanFixture,
  localAt,
  waveformFixture,
} from "./label-fixtures.js";

vi.mock("../src/pages/timeline/PlaybackPlayer.js", () => ({
  PlaybackPlayer: () => <div data-testid="player" />,
}));

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Routes = Parameters<typeof fetchStub>[0];

const EPISODES = [
  episodeMarker({ id: 1, startMs: localAt(12, 10), endMs: localAt(12, 10, 4), kind: "bark" }),
  episodeMarker({
    id: 2,
    startMs: localAt(12, 40),
    endMs: localAt(12, 40, 6),
    kind: "howl",
    review: "confirmed",
  }),
];

function routes(overrides: Routes = {}): Routes {
  return {
    "GET /api/cameras": { body: [cameraFixture()] },
    "GET /api/recordings/fake-1/timeline": { body: { segments: [], gaps: [] } },
    "GET /api/audio/cameras/fake-1/markers": {
      body: audioMarkersFixture({ episodes: EPISODES }),
    },
    "GET /api/audio/cameras/fake-1/waveform": { body: waveformFixture() },
    "GET /api/audio/labels": { body: [] },
    "GET /api/audio/label-spans": { body: [] },
    "GET /api/audio/evaluation": { body: evaluationFixture() },
    ...overrides,
  };
}

function renderPage(stubRoutes: Routes, search: LabelSearch = {}) {
  const stub = fetchStub(stubRoutes);
  vi.stubGlobal("fetch", stub.fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSearchChange = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <AudioLabelPage
        search={{ camera: "fake-1", day: LABEL_DAY, hour: LABEL_HOUR, ...search }}
        onSearchChange={onSearchChange}
      />
    </QueryClientProvider>,
  );
  return { stub, onSearchChange };
}

const key = (k: string) => fireEvent.keyDown(document.body, { key: k });

function bodyOf(stub: ReturnType<typeof fetchStub>, method: string, path: string): unknown {
  const call = stub.calls.findLast((c) => c.init.method === method && c.url.split("?")[0] === path);
  return call ? JSON.parse(String(call.init.body)) : undefined;
}

async function episodesLoaded() {
  const list = await screen.findByRole("region", { name: "Episodes" });
  await within(list).findAllByRole("button");
  return list;
}

describe("AudioLabelPage", () => {
  it("loads the hour and moves between hours through the search", async () => {
    const { stub, onSearchChange } = renderPage(routes());
    await episodesLoaded();
    expect(screen.getByText("2 episodes, 1 unreviewed, 0 labels")).toBeTruthy();
    const waveformCall = stub.calls.find((c) => c.url.includes("/waveform"));
    const query = new URL(waveformCall?.url ?? "", "http://localhost").searchParams;
    expect(query.get("from")).toBe(String(HOUR_START));
    expect(query.get("to")).toBe(String(HOUR_END));

    fireEvent.click(screen.getByRole("button", { name: "Next hour" }));
    expect(onSearchChange).toHaveBeenCalledWith({ camera: "fake-1", day: LABEL_DAY, hour: 13 });
  });

  it("selects episodes with N and labels them with 1-7", async () => {
    const created = audioLabelFixture({ id: 30, episodeId: 1, source: "episode", label: "growl" });
    const { stub } = renderPage(
      routes({ "POST /api/audio/labels": { status: 201, body: created } }),
    );
    await episodesLoaded();

    key("n");
    const selection = screen.getByRole("region", { name: "Selection" });
    expect(selection.textContent).toContain("Bark episode at");
    key("4");
    await waitFor(() =>
      expect(bodyOf(stub, "POST", "/api/audio/labels")).toEqual({
        cameraId: "fake-1",
        episodeId: 1,
        startMs: localAt(12, 10),
        endMs: localAt(12, 10, 4),
        label: "growl",
      }),
    );

    key("n");
    expect(selection.textContent).toContain("Howl episode at");
    key("p");
    expect(selection.textContent).toContain("Bark episode at");
  });

  it("marks a bark at the playhead with B and extends it when B is pressed inside", async () => {
    // A manual bark from 12:00:01.000 to 12:00:02.500 (the playhead lands at 12:00:02 below).
    const existing = audioLabelFixture({
      id: 7,
      startMs: HOUR_START + 1000,
      endMs: HOUR_START + 2500,
      barkCount: 1,
    });
    const { stub } = renderPage(
      routes({
        "GET /api/audio/labels": { body: [existing] },
        "PATCH /api/audio/labels/7": { body: existing },
        "POST /api/audio/labels": { status: 201, body: audioLabelFixture({ id: 8 }) },
      }),
    );
    await screen.findByText(/Bark \(manual\)/);

    key("ArrowRight");
    key("b");
    await waitFor(() =>
      expect(bodyOf(stub, "PATCH", "/api/audio/labels/7")).toEqual({
        endMs: HOUR_START + 3000,
        barkCount: 2,
      }),
    );

    key("ArrowRight");
    key("ArrowRight");
    key("w");
    await waitFor(() =>
      expect(bodyOf(stub, "POST", "/api/audio/labels")).toEqual({
        cameraId: "fake-1",
        startMs: HOUR_START + 6000,
        endMs: HOUR_START + 7000,
        label: "whine",
      }),
    );
  });

  it("deletes the selected label with Del and ignores keys typed in inputs", async () => {
    const label = audioLabelFixture({ id: 7 });
    const { stub } = renderPage(
      routes({
        "GET /api/audio/labels": { body: [label] },
        "DELETE /api/audio/labels/7": { status: 204 },
      }),
    );
    const labels = await screen.findByRole("region", { name: "Labels" });
    fireEvent.click(await within(labels).findByRole("button"));
    fireEvent.keyDown(screen.getByLabelText("Day"), { key: "Delete" });
    expect(stub.calls.some((c) => c.init.method === "DELETE")).toBe(false);

    key("Delete");
    await waitFor(() =>
      expect(
        stub.calls.some((c) => c.init.method === "DELETE" && c.url === "/api/audio/labels/7"),
      ).toBe(true),
    );
  });

  it("marks the hour labelled", async () => {
    const { stub } = renderPage(
      routes({ "POST /api/audio/label-spans": { status: 201, body: labelSpanFixture() } }),
    );
    await episodesLoaded();
    expect(screen.getByText("Not labelled")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark hour labelled" }));
    await waitFor(() =>
      expect(bodyOf(stub, "POST", "/api/audio/label-spans")).toEqual({
        cameraId: "fake-1",
        startMs: HOUR_START,
        endMs: HOUR_END,
      }),
    );
  });

  it("completes a span only without unreviewed episodes and explains a 409", async () => {
    const reviewed = EPISODES.map((e) => ({ ...e, review: "confirmed" as const }));
    const { stub } = renderPage(
      routes({
        "GET /api/audio/cameras/fake-1/markers": {
          body: audioMarkersFixture({ episodes: reviewed }),
        },
        "GET /api/audio/label-spans": {
          body: [labelSpanFixture({ counts: { episodes: 2, unreviewed: 0, labels: 2 } })],
        },
        "PATCH /api/audio/label-spans/5": {
          status: 409,
          body: { error: { code: "unreviewed_episodes", message: "1 episode is unreviewed" } },
        },
      }),
    );
    const complete = await screen.findByRole("button", { name: "Mark complete" });
    expect(screen.getByText("Labelled, in progress")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Mark hour labelled" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await waitFor(() => expect((complete as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(complete);
    expect(
      await screen.findByText("Review every episode in the span before marking it complete."),
    ).toBeTruthy();
    expect(bodyOf(stub, "PATCH", "/api/audio/label-spans/5")).toEqual({ complete: true });

    fireEvent.click(screen.getByRole("checkbox", { name: "Held out" }));
    await waitFor(() =>
      expect(bodyOf(stub, "PATCH", "/api/audio/label-spans/5")).toEqual({ heldOut: true }),
    );
  });

  it("keeps Mark complete disabled while an episode is unreviewed", async () => {
    renderPage(routes({ "GET /api/audio/label-spans": { body: [labelSpanFixture()] } }));
    await episodesLoaded();
    const complete = await screen.findByRole("button", { name: "Mark complete" });
    expect((complete as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("EvaluationPanel", () => {
  it("evaluates the held-out spans, then selected spans, and exports a dataset", async () => {
    const { stub } = renderPage(
      routes({
        "GET /api/audio/label-spans": {
          body: [
            labelSpanFixture({ complete: true, counts: { episodes: 2, unreviewed: 0, labels: 3 } }),
          ],
        },
        "POST /api/audio/export": { status: 202, body: { jobId: "job-1" } },
        "GET /api/audio/export/job-1": {
          body: { state: "done", path: "exports/audio-dataset-1", clips: 3 },
        },
      }),
    );
    const panel = await screen.findByRole("region", { name: "Evaluation" });
    expect(await within(panel).findByText("1 of 2 hours within tolerance")).toBeTruthy();
    expect(panel.textContent).toContain("precision 56 %");
    expect(panel.textContent).toContain("recall 83 %");
    const first = stub.calls.find((c) => c.url.startsWith("/api/audio/evaluation"));
    const q = new URL(first?.url ?? "", "http://localhost").searchParams;
    expect(q.get("heldOut")).toBe("true");
    expect(q.get("tolerancePct")).toBe("20");
    expect(q.get("toleranceAbs")).toBe("1");
    expect(q.get("spanIds")).toBeNull();

    const exportButton = within(panel).getByRole("button", { name: /Export dataset/ });
    expect((exportButton as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(panel).getByRole("radio", { name: "Selected spans" }));
    expect(within(panel).getByText("Select the spans to evaluate.")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Use span 5" }));
    fireEvent.change(within(panel).getByRole("spinbutton", { name: /Tolerance %/ }), {
      target: { value: "10" },
    });
    await waitFor(() => {
      const last = stub.calls.findLast((c) => c.url.startsWith("/api/audio/evaluation"));
      const params = new URL(last?.url ?? "", "http://localhost").searchParams;
      expect(params.get("spanIds")).toBe("5");
      expect(params.get("tolerancePct")).toBe("10");
    });

    fireEvent.click(within(panel).getByRole("button", { name: "Export dataset (1 span)" }));
    expect(await within(panel).findByText(/Exported 3 clips/)).toBeTruthy();
    expect(bodyOf(stub, "POST", "/api/audio/export")).toEqual({ spanIds: [5] });
  });

  it("evaluates a selected held-out span but never exports it", async () => {
    const { stub } = renderPage(
      routes({
        "GET /api/audio/label-spans": {
          body: [
            labelSpanFixture({ complete: true, counts: { episodes: 2, unreviewed: 0, labels: 3 } }),
            labelSpanFixture({
              id: 6,
              startMs: HOUR_END,
              endMs: HOUR_END + 3_600_000,
              complete: true,
              heldOut: true,
              counts: { episodes: 1, unreviewed: 0, labels: 1 },
            }),
          ],
        },
        "POST /api/audio/export": { status: 202, body: { jobId: "job-1" } },
        "GET /api/audio/export/job-1": {
          body: { state: "done", path: "exports/audio-dataset-1", clips: 3 },
        },
      }),
    );
    const panel = await screen.findByRole("region", { name: "Evaluation" });
    fireEvent.click(await within(panel).findByRole("radio", { name: "Selected spans" }));
    fireEvent.click(await within(panel).findByRole("checkbox", { name: "Use span 6" }));
    // Only the held-out span: it is evaluated, and nothing can be exported.
    await waitFor(() => {
      const last = stub.calls.findLast((c) => c.url.startsWith("/api/audio/evaluation"));
      expect(new URL(last?.url ?? "", "http://localhost").searchParams.get("spanIds")).toBe("6");
    });
    const none = within(panel).getByRole("button", { name: "Export dataset (0 spans)" });
    expect((none as HTMLButtonElement).disabled).toBe(true);
    expect(panel.textContent).toContain("1 held-out span is evaluated but never exported.");

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Use span 5" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Export dataset (1 span)" }));
    expect(await within(panel).findByText(/Exported 3 clips/)).toBeTruthy();
    expect(bodyOf(stub, "POST", "/api/audio/export")).toEqual({ spanIds: [5] });
  });
});

describe("TimelinePage bark lane", () => {
  it("loads the day's bark markers and adds their kinds to the legend", async () => {
    const day = localDayBounds(LABEL_DAY);
    const stub = fetchStub({
      "GET /api/cameras/fake-1": { body: cameraFixture() },
      "GET /api/recordings/fake-1/timeline": { body: { segments: [], gaps: [] } },
      "GET /api/recordings/fake-1/days": { body: [] },
      "GET /api/audio/cameras/fake-1/markers": {
        body: audioMarkersFixture({ episodes: [EPISODES[0] ?? episodeMarker()] }),
      },
    });
    vi.stubGlobal("fetch", stub.fetch);
    const rootRoute = createRootRoute({ component: Outlet });
    const page = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <TimelinePage cameraId="fake-1" t={localAt(12)} />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([page]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );

    const legend = await screen.findByRole("list", { name: "Legend" });
    await waitFor(() => expect(legend.textContent).toContain("Bark"));
    expect(legend.textContent).toContain("Not listened to");
    const call = stub.calls.find((c) => c.url.startsWith("/api/audio/cameras/fake-1/markers"));
    const q = new URL(call?.url ?? "", "http://localhost").searchParams;
    expect(q.get("from")).toBe(String(day.startMs));
    expect(q.get("to")).toBe(String(day.endMs));
    // The analytics markers 404 here: only their lane reports it.
    expect(await screen.findByText(/Events could not be loaded/)).toBeTruthy();
    expect(screen.queryByText(/Barks could not be loaded/)).toBeNull();
  });
});
