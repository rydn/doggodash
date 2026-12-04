// Canvas strip of one hour on the labelling page: the labelled span band, the detected episodes
// (top row), the audio waveform, the labels (bottom row), the time that was not listened to
// (hatched) and the playhead. Clicking an episode or a label selects it; anywhere else seeks.
import type { AudioLabel, AudioLabelSpan, AudioMarkers, Waveform } from "@doggodash/shared/api";
import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";
import { audioOffSpans, barkEndMs } from "../timeline/timeline-bark-math.js";
import { formatClock, type Span, spanBars, timeToX, xToTime } from "../timeline/timeline-math.js";
import styles from "./AudioLabel.module.css";
import { type EpisodeMarker, rangeAt, waveformColumns } from "./label-math.js";
import { AUDIO_LABEL_COLORS, BARK_KIND_COLORS } from "./labels.js";

const HEIGHT = 132;
const SPAN_TOP = 0;
const SPAN_HEIGHT = 4;
const EPISODE_TOP = 8;
const ROW_HEIGHT = 16;
const WAVE_TOP = 28;
const WAVE_HEIGHT = 76;
const LABEL_TOP = 110;
/** Clicks this close to an episode or label (in pixels) still hit it. */
const HIT_PX = 4;

export type Selection = { type: "episode"; id: number } | { type: "label"; id: number };

export interface WaveformStripProps {
  view: Span;
  waveform: Waveform | null;
  markers: AudioMarkers | null;
  labels: readonly AudioLabel[];
  spans: readonly AudioLabelSpan[];
  playheadMs: number | null;
  selected: Selection | null;
  nowMs: number;
  onSeek(t: number): void;
  onSelect(selection: Selection, startMs: number): void;
}

function cssVar(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

export function WaveformStrip({
  view,
  waveform,
  markers,
  labels,
  spans,
  playheadMs,
  selected,
  nowMs,
  onSeek,
  onSelect,
}: WaveformStripProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [hoverMs, setHoverMs] = useState<number | null>(null);

  const episodes: readonly EpisodeMarker[] = markers?.episodes ?? [];
  const columns = useMemo(
    () => (waveform ? waveformColumns(waveform, view, width) : []),
    [waveform, view, width],
  );
  const offSpans = useMemo(
    () => (markers ? audioOffSpans(markers.coverage, view, nowMs) : []),
    [markers, view, nowMs],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => setWidth(canvas.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = width > 0 ? canvas?.getContext("2d") : null;
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = HEIGHT * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, HEIGHT);

    const colors = {
      track: cssVar(canvas, "--surface-2", "#222631"),
      wave: cssVar(canvas, "--text", "#e6e8ee"),
      text: cssVar(canvas, "--text-muted", "#9aa1b2"),
      ok: cssVar(canvas, "--ok", "#3ccf7e"),
      accent: cssVar(canvas, "--accent", "#5b9dff"),
    };
    const x = (t: number) => Math.max(0, Math.min(width, timeToX(t, view, width)));

    ctx.fillStyle = colors.track;
    ctx.fillRect(0, WAVE_TOP, width, WAVE_HEIGHT);

    // Labelled spans: green once complete.
    for (const s of spans) {
      if (s.endMs <= view.startMs || s.startMs >= view.endMs) continue;
      ctx.fillStyle = s.complete ? colors.ok : colors.accent;
      ctx.fillRect(x(s.startMs), SPAN_TOP, Math.max(1, x(s.endMs) - x(s.startMs)), SPAN_HEIGHT);
    }

    // Not listened to: hatched over the waveform.
    ctx.save();
    ctx.strokeStyle = colors.text;
    ctx.lineWidth = 1;
    for (const bar of spanBars(offSpans, view, width)) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(bar.x, WAVE_TOP, bar.width, WAVE_HEIGHT);
      ctx.clip();
      for (let hx = bar.x - WAVE_HEIGHT; hx < bar.x + bar.width; hx += 6) {
        ctx.moveTo(hx, WAVE_TOP + WAVE_HEIGHT);
        ctx.lineTo(hx + WAVE_HEIGHT, WAVE_TOP);
      }
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    // Waveform: one centred bar per pixel column.
    ctx.fillStyle = colors.wave;
    const mid = WAVE_TOP + WAVE_HEIGHT / 2;
    columns.forEach((value, col) => {
      if (value === null || value < 0) return;
      const h = Math.max(1, (value / 255) * WAVE_HEIGHT);
      ctx.fillRect(col, mid - h / 2, 1, h);
    });

    const drawRow = (
      items: readonly { id: number; startMs: number; endMs: number; color: string }[],
      top: number,
      kind: Selection["type"],
    ) => {
      for (const item of items) {
        if (item.endMs < view.startMs || item.startMs > view.endMs) continue;
        const x0 = x(item.startMs);
        const w = Math.max(2, x(item.endMs) - x0);
        ctx.fillStyle = item.color;
        ctx.globalAlpha = 0.85;
        ctx.fillRect(x0, top, w, ROW_HEIGHT);
        ctx.globalAlpha = 0.18;
        ctx.fillRect(x0, WAVE_TOP, w, WAVE_HEIGHT);
        ctx.globalAlpha = 1;
        if (selected?.type === kind && selected.id === item.id) {
          ctx.strokeStyle = colors.wave;
          ctx.lineWidth = 2;
          ctx.strokeRect(x0 - 1, top - 1, w + 2, ROW_HEIGHT + 2);
        }
      }
    };
    drawRow(
      episodes.map((e) => ({
        id: e.id,
        startMs: e.startMs,
        endMs: barkEndMs(e, nowMs),
        color: BARK_KIND_COLORS[e.kind],
      })),
      EPISODE_TOP,
      "episode",
    );
    drawRow(
      labels.map((l) => ({ ...l, color: AUDIO_LABEL_COLORS[l.label] })),
      LABEL_TOP,
      "label",
    );

    for (const [t, color] of [
      [hoverMs, colors.text],
      [playheadMs, colors.wave],
    ] as const) {
      if (t === null || t < view.startMs || t > view.endMs) continue;
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(x(t)) - 1, EPISODE_TOP, 2, HEIGHT - EPISODE_TOP);
    }
  }, [
    width,
    view,
    columns,
    offSpans,
    spans,
    episodes,
    labels,
    selected,
    hoverMs,
    playheadMs,
    nowMs,
  ]);

  const pointAt = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const onClick = (e: PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = pointAt(e);
    const t = xToTime(x, view, width);
    const tolMs = width > 0 ? (HIT_PX / width) * (view.endMs - view.startMs) : 0;
    if (y < WAVE_TOP) {
      const ep = rangeAt(episodes, t, tolMs, nowMs);
      if (ep) return onSelect({ type: "episode", id: ep.id }, ep.startMs);
    } else if (y >= LABEL_TOP - 2) {
      const label = rangeAt(labels, t, tolMs, nowMs);
      if (label) return onSelect({ type: "label", id: label.id }, label.startMs);
    }
    onSeek(t);
  };

  return (
    <div className={styles["strip"]}>
      <canvas
        ref={canvasRef}
        className={styles["canvas"]}
        style={{ height: HEIGHT }}
        aria-label="Waveform"
        onPointerUp={onClick}
        onPointerMove={(e) => setHoverMs(xToTime(pointAt(e).x, view, width))}
        onPointerLeave={() => setHoverMs(null)}
      />
      {hoverMs !== null && <span className={styles["hover"]}>{formatClock(hoverMs)}</span>}
    </div>
  );
}
