// Labelling page (/audio/label): pick a camera, day and hour, listen through it with the
// waveform strip and the player, review every detected episode (keys 1-7), mark every missed
// bark (B/H/W/G), then mark the hour labelled and complete. The evaluation panel below compares
// the detector with the complete spans.
import type { AudioLabel, AudioLabelKind, AudioLabelSpan } from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { PlaybackPlayer, type SeekRequest } from "../timeline/PlaybackPlayer.js";
import type { PlaybackStatus } from "../timeline/playback-source.js";
import { barkMarkersQuery, timelineQuery } from "../timeline/queries.js";
import { barkSeekMs } from "../timeline/timeline-bark-math.js";
import { formatClock, localDayKey, type Span } from "../timeline/timeline-math.js";
import styles from "./AudioLabel.module.css";
import { EvaluationPanel } from "./EvaluationPanel.js";
import {
  adjacentEpisode,
  coversHour,
  dayHourOf,
  episodeLabelBody,
  episodesIn,
  hourSpan,
  LABEL_KEYS,
  LABEL_STEP_MS,
  type LabelSearch,
  MARK_KEYS,
  markAt,
  shiftHour,
  spanForHour,
} from "./label-math.js";
import {
  AUDIO_LABEL_COLORS,
  AUDIO_LABEL_NAMES,
  BARK_KIND_COLORS,
  BARK_KIND_LABELS,
  BARK_REVIEW_LABELS,
} from "./labels.js";
import {
  audioApi,
  invalidateAfterLabelling,
  labelSpansQuery,
  labelsQuery,
  waveformQuery,
} from "./queries.js";
import { type Selection, WaveformStrip } from "./WaveformStrip.js";

const HOURS = Array.from({ length: 24 }, (_, h) => h);

export interface AudioLabelPageProps {
  search: LabelSearch;
  onSearchChange(next: LabelSearch): void;
}

export function AudioLabelPage({ search, onSearchChange }: AudioLabelPageProps) {
  const cameras = useQuery(camerasQuery());
  const spans = useQuery(labelSpansQuery());
  const [fallback] = useState(() => dayHourOf(Date.now()));
  const cameraId = search.camera ?? cameras.data?.[0]?.id ?? null;
  const day = search.day ?? fallback.day;
  const hour = search.hour ?? fallback.hour;
  const span = useMemo(() => hourSpan(day, hour), [day, hour]);
  const cameraNames = useMemo(
    () => Object.fromEntries((cameras.data ?? []).map((c) => [c.id, c.name])),
    [cameras.data],
  );

  const set = (next: Partial<LabelSearch>) => {
    const merged: LabelSearch = { day, hour, ...next };
    if (cameraId !== null) merged.camera = next.camera ?? cameraId;
    onSearchChange(merged);
  };
  const step = (delta: number) => set(shiftHour(day, hour, delta));

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Label barks</h1>
      </header>

      <div className={styles["toolbar"]}>
        <label>
          Camera{" "}
          <select
            value={cameraId ?? ""}
            onChange={(e) => set({ camera: e.target.value })}
            disabled={!cameras.data?.length}
          >
            {(cameras.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Day{" "}
          <input
            type="date"
            value={day}
            max={localDayKey(Date.now())}
            onChange={(e) => {
              if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) set({ day: e.target.value });
            }}
          />
        </label>
        <label>
          Hour{" "}
          <select value={hour} onChange={(e) => set({ hour: Number(e.target.value) })}>
            {HOURS.map((h) => (
              <option key={h} value={h}>
                {String(h).padStart(2, "0")}:00
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => step(-1)}>
          Previous hour
        </button>
        <button type="button" onClick={() => step(1)} disabled={span.endMs > Date.now()}>
          Next hour
        </button>
      </div>

      {cameras.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the cameras: {errorMessage(cameras.error)}
        </p>
      )}
      {cameras.isSuccess && cameraId === null && (
        <p className={styles["muted"]}>No cameras are configured.</p>
      )}
      {cameraId !== null && (
        <HourLabeller
          key={`${cameraId}-${span.startMs}`}
          cameraId={cameraId}
          span={span}
          spans={spans.data ?? []}
        />
      )}

      <EvaluationPanel spans={spans.data ?? []} cameraNames={cameraNames} />
    </div>
  );
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "SELECT" ||
    target.tagName === "TEXTAREA"
  );
}

function spanErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "unreviewed_episodes") {
    return "Review every episode in the span before marking it complete.";
  }
  return errorMessage(error);
}

function HourLabeller({
  cameraId,
  span,
  spans,
}: {
  cameraId: string;
  span: Span;
  spans: readonly AudioLabelSpan[];
}) {
  const client = useQueryClient();
  const timeline = useQuery(timelineQuery(cameraId, span));
  const markers = useQuery(barkMarkersQuery(cameraId, span));
  const waveform = useQuery(waveformQuery(cameraId, span));
  const labels = useQuery(labelsQuery(cameraId, span));

  const [playheadMs, setPlayheadMs] = useState<number | null>(null);
  const [seek, setSeek] = useState<SeekRequest | null>(null);
  const [status, setStatus] = useState<PlaybackStatus>({ kind: "idle" });
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const nowMs = Date.now();
  const segments = timeline.data?.segments ?? [];
  const episodes = episodesIn(markers.data?.episodes ?? [], span, nowMs);
  const labelList: readonly AudioLabel[] = labels.data ?? [];
  const labelOfEpisode = (episodeId: number) => labelList.find((l) => l.episodeId === episodeId);
  const unreviewed = episodes.filter((e) => e.review === "unreviewed").length;
  const hourSpanRow = spanForHour(spans, cameraId, span);

  const selectedEpisode =
    selected?.type === "episode" ? (episodes.find((e) => e.id === selected.id) ?? null) : null;
  const selectedLabel =
    selected?.type === "label"
      ? (labelList.find((l) => l.id === selected.id) ?? null)
      : selectedEpisode
        ? (labelOfEpisode(selectedEpisode.id) ?? null)
        : null;

  const goTo = (ms: number) => {
    const t = Math.min(span.endMs, Math.max(span.startMs, ms));
    setPlayheadMs(t);
    setSeek((prev) => ({ ms: t, seq: (prev?.seq ?? 0) + 1 }));
  };

  const onDone = () => {
    setNotice(null);
    return invalidateAfterLabelling(client);
  };
  const onFail = (error: unknown) => setNotice(errorMessage(error));

  const createLabel = useMutation({
    mutationFn: audioApi.createLabel,
    onSuccess: (label) => {
      if (label.source === "manual") setSelected({ type: "label", id: label.id });
      return onDone();
    },
    onError: onFail,
  });
  const patchLabel = useMutation({
    mutationFn: (v: { id: number; patch: Parameters<typeof audioApi.patchLabel>[1] }) =>
      audioApi.patchLabel(v.id, v.patch),
    onSuccess: onDone,
    onError: onFail,
  });
  const deleteLabel = useMutation({
    mutationFn: audioApi.deleteLabel,
    onSuccess: onDone,
    onError: onFail,
  });
  const createSpan = useMutation({
    mutationFn: audioApi.createSpan,
    onSuccess: onDone,
    onError: (e) => setNotice(spanErrorMessage(e)),
  });
  const patchSpan = useMutation({
    mutationFn: (v: { id: number; patch: Parameters<typeof audioApi.patchSpan>[1] }) =>
      audioApi.patchSpan(v.id, v.patch),
    onSuccess: onDone,
    onError: (e) => setNotice(spanErrorMessage(e)),
  });

  const mark = (kind: AudioLabelKind) => {
    if (playheadMs === null) {
      setNotice("Pick a time on the waveform first.");
      return;
    }
    const action = markAt(labelList, cameraId, playheadMs, kind);
    if (action.kind === "create") createLabel.mutate(action.body);
    else {
      setSelected({ type: "label", id: action.labelId });
      patchLabel.mutate({ id: action.labelId, patch: action.patch });
    }
  };

  const labelSelected = (kind: AudioLabelKind) => {
    if (selectedEpisode) {
      if (selectedEpisode.endMs === null) {
        setNotice("This episode is still open; label it once it ended.");
        return;
      }
      createLabel.mutate(episodeLabelBody(cameraId, selectedEpisode, kind, Date.now()));
    } else if (selected?.type === "label" && selectedLabel) {
      patchLabel.mutate({ id: selectedLabel.id, patch: { label: kind } });
    } else {
      setNotice("Select an episode first (N / P).");
    }
  };

  const deleteSelected = () => {
    if (!selectedLabel) {
      setNotice(selected ? "The selection has no label to delete." : "Nothing is selected.");
      return;
    }
    deleteLabel.mutate(selectedLabel.id);
    if (selected?.type === "label") setSelected(null);
  };

  const stepEpisode = (direction: 1 | -1) => {
    const from = selectedEpisode
      ? { startMs: selectedEpisode.startMs, id: selectedEpisode.id }
      : playheadMs === null
        ? null
        : { startMs: playheadMs };
    const next = adjacentEpisode(episodes, from, direction);
    if (!next) return;
    setSelected({ type: "episode", id: next.id });
    goTo(barkSeekMs(next.startMs, span));
  };

  const togglePlay = () => {
    if (seek === null) goTo(playheadMs ?? span.startMs);
    else setPaused((p) => !p);
  };

  const markHour = () =>
    createSpan.mutate({
      cameraId,
      startMs: span.startMs,
      endMs: Math.min(span.endMs, Math.max(span.startMs + 1000, Date.now())),
    });

  // Keys go through a ref so the listener always sees the latest state.
  const onKey = useRef<(e: KeyboardEvent) => void>(() => undefined);
  onKey.current = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const base = playheadMs ?? span.startMs;
    if (key === " ") {
      if (e.target instanceof HTMLButtonElement) return;
      togglePlay();
    } else if (key === "ArrowLeft") goTo(base - LABEL_STEP_MS);
    else if (key === "ArrowRight") goTo(base + LABEL_STEP_MS);
    else if (key === "n") stepEpisode(1);
    else if (key === "p") stepEpisode(-1);
    else if (key === "Delete" || key === "Backspace") deleteSelected();
    else if (MARK_KEYS[key]) mark(MARK_KEYS[key]);
    else if (/^[1-7]$/.test(key)) {
      const kind = LABEL_KEYS[Number(key) - 1];
      if (kind) labelSelected(kind);
    } else return;
    e.preventDefault();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const busy = createLabel.isPending || patchLabel.isPending || deleteLabel.isPending;

  return (
    <>
      <section className={styles["panel"]} aria-label="Hour">
        <div className={styles["toolbar"]}>
          <span>
            {episodes.length} episode{episodes.length === 1 ? "" : "s"}, {unreviewed} unreviewed,{" "}
            {labelList.length} label{labelList.length === 1 ? "" : "s"}
          </span>
          <span className={styles["muted"]}>
            {hourSpanRow === null
              ? "Not labelled"
              : `${hourSpanRow.complete ? "Labelled, complete" : "Labelled, in progress"}${
                  hourSpanRow.heldOut ? " · held out" : ""
                }`}
          </span>
          <button
            type="button"
            onClick={markHour}
            disabled={
              createSpan.isPending || (hourSpanRow !== null && coversHour(hourSpanRow, span))
            }
          >
            Mark hour labelled
          </button>
          {hourSpanRow && (
            <>
              <button
                type="button"
                className={hourSpanRow.complete ? undefined : "primary"}
                disabled={
                  patchSpan.isPending ||
                  (!hourSpanRow.complete && (unreviewed > 0 || hourSpanRow.counts.unreviewed > 0))
                }
                onClick={() =>
                  patchSpan.mutate({
                    id: hourSpanRow.id,
                    patch: { complete: !hourSpanRow.complete },
                  })
                }
              >
                {hourSpanRow.complete ? "Reopen span" : "Mark complete"}
              </button>
              <label>
                <input
                  type="checkbox"
                  checked={hourSpanRow.heldOut}
                  disabled={patchSpan.isPending}
                  onChange={(e) =>
                    patchSpan.mutate({ id: hourSpanRow.id, patch: { heldOut: e.target.checked } })
                  }
                />{" "}
                Held out
              </label>
            </>
          )}
        </div>
        {notice && (
          <p role="status" className={styles["error"]}>
            {notice}
          </p>
        )}
      </section>

      {(markers.isError || waveform.isError || labels.isError || timeline.isError) && (
        <p role="alert" className={styles["error"]}>
          Could not load this hour:{" "}
          {errorMessage(markers.error ?? waveform.error ?? labels.error ?? timeline.error)}
        </p>
      )}

      <WaveformStrip
        view={span}
        waveform={waveform.data ?? null}
        markers={markers.data ?? null}
        labels={labelList}
        spans={spans.filter((s) => s.cameraId === cameraId)}
        playheadMs={playheadMs}
        selected={selected}
        nowMs={nowMs}
        onSeek={goTo}
        onSelect={(sel, startMs) => {
          setSelected(sel);
          goTo(sel.type === "episode" ? barkSeekMs(startMs, span) : startMs);
        }}
      />

      <div className={styles["player"]}>
        <PlaybackPlayer
          cameraId={cameraId}
          segments={segments}
          bounds={span}
          seek={seek}
          rate={1}
          paused={paused}
          onTime={setPlayheadMs}
          onStatus={(s) => {
            setStatus(s);
            if (s.kind === "playing") setPaused(false);
            if (s.kind === "paused") setPaused(true);
          }}
          onEnded={() => setPaused(true)}
        />
        {seek === null && (
          <p className={styles["overlay"]}>Click the waveform or press Space to play.</p>
        )}
        {(status.kind === "nothing" || status.kind === "error") && (
          <p className={styles["overlay"]} role={status.kind === "error" ? "alert" : undefined}>
            {status.message}
          </p>
        )}
      </div>

      <div className={styles["toolbar"]}>
        <span className={styles["clock"]} aria-live="polite">
          {playheadMs === null ? "--:--:--" : formatClock(playheadMs)}
        </span>
        <button type="button" onClick={() => goTo((playheadMs ?? span.startMs) - LABEL_STEP_MS)}>
          -2 s
        </button>
        <button type="button" onClick={togglePlay}>
          {seek === null || paused ? "Play" : "Pause"}
        </button>
        <button type="button" onClick={() => goTo((playheadMs ?? span.startMs) + LABEL_STEP_MS)}>
          +2 s
        </button>
        <button type="button" onClick={() => stepEpisode(-1)}>
          Previous episode
        </button>
        <button type="button" onClick={() => stepEpisode(1)}>
          Next episode
        </button>
        {(Object.entries(MARK_KEYS) as [string, AudioLabelKind][]).map(([key, kind]) => (
          <button key={key} type="button" disabled={busy} onClick={() => mark(kind)}>
            Mark {AUDIO_LABEL_NAMES[kind].toLowerCase()}
          </button>
        ))}
      </div>
      <p className={styles["keys"]}>
        <kbd>Space</kbd> play/pause · <kbd>←</kbd>/<kbd>→</kbd> 2 s · <kbd>B</kbd> <kbd>H</kbd>{" "}
        <kbd>W</kbd> <kbd>G</kbd> mark bark/howl/whine/growl at the playhead · <kbd>N</kbd>/
        <kbd>P</kbd> next/previous episode · <kbd>1</kbd>-<kbd>7</kbd> label the selection ·{" "}
        <kbd>Del</kbd> delete its label
      </p>

      <div className={styles["columns"]}>
        <section className={styles["panel"]} aria-label="Selection">
          <h2>Selection</h2>
          {selectedEpisode ? (
            <p>
              <i
                className={styles["swatch"]}
                style={{ background: BARK_KIND_COLORS[selectedEpisode.kind] }}
              />
              {BARK_KIND_LABELS[selectedEpisode.kind]} episode at{" "}
              {formatClock(selectedEpisode.startMs)} · {BARK_REVIEW_LABELS[selectedEpisode.review]}
              {selectedLabel && ` · labelled ${AUDIO_LABEL_NAMES[selectedLabel.label]}`}
            </p>
          ) : selectedLabel ? (
            <p>
              {AUDIO_LABEL_NAMES[selectedLabel.label]} ({selectedLabel.source}) from{" "}
              {formatClock(selectedLabel.startMs)} to {formatClock(selectedLabel.endMs)}
              {selectedLabel.barkCount !== null && ` · ${selectedLabel.barkCount} barks`}
            </p>
          ) : (
            <p className={styles["muted"]}>Select an episode or a label.</p>
          )}
          <div className={styles["toolbar"]}>
            {LABEL_KEYS.map((kind, i) => (
              <button
                key={kind}
                type="button"
                disabled={busy || (!selectedEpisode && selected?.type !== "label")}
                onClick={() => labelSelected(kind)}
                aria-pressed={selectedLabel?.label === kind}
              >
                {i + 1} {AUDIO_LABEL_NAMES[kind]}
              </button>
            ))}
            <button type="button" disabled={busy || !selectedLabel} onClick={deleteSelected}>
              Delete label
            </button>
          </div>
        </section>

        <section className={styles["panel"]} aria-label="Episodes">
          <h2>Episodes</h2>
          {episodes.length === 0 ? (
            <p className={styles["muted"]}>No episodes in this hour.</p>
          ) : (
            <ul className={styles["list"]}>
              {episodes.map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    aria-pressed={selected?.type === "episode" && selected.id === e.id}
                    onClick={() => {
                      setSelected({ type: "episode", id: e.id });
                      goTo(barkSeekMs(e.startMs, span));
                    }}
                  >
                    <i
                      className={styles["swatch"]}
                      style={{ background: BARK_KIND_COLORS[e.kind] }}
                    />
                    {formatClock(e.startMs)} {BARK_KIND_LABELS[e.kind]} ·{" "}
                    {BARK_REVIEW_LABELS[e.review]}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={styles["panel"]} aria-label="Labels">
          <h2>Labels</h2>
          {labelList.length === 0 ? (
            <p className={styles["muted"]}>No labels in this hour.</p>
          ) : (
            <ul className={styles["list"]}>
              {labelList.map((l) => (
                <li key={l.id}>
                  <button
                    type="button"
                    aria-pressed={selected?.type === "label" && selected.id === l.id}
                    onClick={() => {
                      setSelected({ type: "label", id: l.id });
                      goTo(l.startMs);
                    }}
                  >
                    <i
                      className={styles["swatch"]}
                      style={{ background: AUDIO_LABEL_COLORS[l.label] }}
                    />
                    {formatClock(l.startMs)} {AUDIO_LABEL_NAMES[l.label]}
                    {l.source === "manual" ? " (manual)" : ""}
                    {l.barkCount !== null ? ` · ${l.barkCount}×` : ""}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
