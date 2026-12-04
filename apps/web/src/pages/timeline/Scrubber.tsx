// Canvas scrubber: recorded segments (degraded ones in another colour), hatched gaps, local-time
// ticks, the playhead and the clip selection. Click or drag to pick a time; arrow keys step by
// a minute (shift: 10 minutes).
import type { Gap, TimelineSegment } from "@doggodash/shared/api";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import styles from "./Timeline.module.css";
import {
  formatClock,
  MINUTE_MS,
  type Span,
  timelineBars,
  timelineTicks,
  timeToX,
  xToTime,
} from "./timeline-math.js";

const HEIGHT = 64;
const BAR_TOP = 22;
const BAR_HEIGHT = 30;

export interface ScrubberProps {
  view: Span;
  segments: readonly TimelineSegment[];
  gaps: readonly Gap[];
  playheadMs: number | null;
  selection: Span | null;
  onSeek(t: number): void;
}

function cssVar(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

export function Scrubber({ view, segments, gaps, playheadMs, selection, onSeek }: ScrubberProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const dragging = useRef(false);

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
      main: cssVar(canvas, "--ok", "#3ccf7e"),
      sub: cssVar(canvas, "--warn", "#f2b33d"),
      gap: cssVar(canvas, "--danger", "#ff6b6b"),
      text: cssVar(canvas, "--text-muted", "#9aa1b2"),
      playhead: cssVar(canvas, "--text", "#e6e8ee"),
      accent: cssVar(canvas, "--accent", "#5b9dff"),
    };

    ctx.fillStyle = colors.track;
    ctx.fillRect(0, BAR_TOP, width, BAR_HEIGHT);

    const bars = timelineBars(segments, gaps, view, width);
    for (const bar of bars) {
      if (bar.kind === "gap") continue;
      ctx.fillStyle = bar.kind === "main" ? colors.main : colors.sub;
      ctx.fillRect(bar.x, BAR_TOP, bar.width, BAR_HEIGHT);
    }
    // Gaps last, hatched, so they stay visible over neighbouring segments.
    ctx.save();
    ctx.strokeStyle = colors.gap;
    ctx.lineWidth = 1;
    for (const bar of bars) {
      if (bar.kind !== "gap") continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(bar.x, BAR_TOP, bar.width, BAR_HEIGHT);
      ctx.clip();
      for (let x = bar.x - BAR_HEIGHT; x < bar.x + bar.width; x += 6) {
        ctx.moveTo(x, BAR_TOP + BAR_HEIGHT);
        ctx.lineTo(x + BAR_HEIGHT, BAR_TOP);
      }
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    if (selection) {
      const x0 = timeToX(selection.startMs, view, width);
      const x1 = timeToX(selection.endMs, view, width);
      ctx.fillStyle = colors.accent;
      ctx.globalAlpha = 0.3;
      ctx.fillRect(x0, BAR_TOP - 4, Math.max(2, x1 - x0), BAR_HEIGHT + 8);
      ctx.globalAlpha = 1;
    }

    ctx.fillStyle = colors.text;
    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "top";
    for (const tick of timelineTicks(view, width)) {
      ctx.fillRect(tick.x, 14, 1, 6);
      ctx.fillText(tick.label, Math.min(tick.x + 2, width - 30), 1);
    }

    for (const [t, color] of [
      [hoverMs, colors.text],
      [playheadMs, colors.playhead],
    ] as const) {
      if (t === null || t < view.startMs || t > view.endMs) continue;
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(timeToX(t, view, width)) - 1, BAR_TOP - 6, 2, BAR_HEIGHT + 12);
    }
  }, [width, view, segments, gaps, playheadMs, selection, hoverMs]);

  const timeAt = (e: PointerEvent<HTMLCanvasElement>) =>
    xToTime(e.clientX - e.currentTarget.getBoundingClientRect().left, view, width);

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const step = (e.shiftKey ? 10 : 1) * MINUTE_MS;
    const base = playheadMs ?? view.startMs;
    if (e.key === "ArrowLeft") onSeek(Math.max(view.startMs, base - step));
    else if (e.key === "ArrowRight") onSeek(Math.min(view.endMs, base + step));
    else return;
    e.preventDefault();
  };

  return (
    <div className={styles["scrubber"]}>
      <canvas
        ref={canvasRef}
        className={styles["canvas"]}
        style={{ height: HEIGHT }}
        role="slider"
        tabIndex={0}
        aria-label="Timeline"
        aria-valuemin={view.startMs}
        aria-valuemax={view.endMs}
        aria-valuenow={playheadMs ?? view.startMs}
        aria-valuetext={playheadMs === null ? "No time selected" : formatClock(playheadMs)}
        onKeyDown={onKeyDown}
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setHoverMs(timeAt(e));
        }}
        onPointerMove={(e) => setHoverMs(timeAt(e))}
        onPointerUp={(e) => {
          if (!dragging.current) return;
          dragging.current = false;
          onSeek(timeAt(e));
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
        onPointerLeave={() => {
          if (!dragging.current) setHoverMs(null);
        }}
      />
      {hoverMs !== null && <span className={styles["hover"]}>{formatClock(hoverMs)}</span>}
    </div>
  );
}
