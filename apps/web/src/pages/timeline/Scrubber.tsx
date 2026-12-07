// Canvas scrubber: recorded segments (degraded ones in another colour), hatched gaps, local-time
// ticks, the playhead and the clip selection. Click or drag to pick a time; arrow keys step by
// a minute (shift: 10 minutes). With markers, a lane under the bar shows analytics tracks in
// class colours and hatches the time that was not analysed; clicking a track calls onMarker.
// With barks, a second lane shows bark episodes in kind colours and hatches the time that was not
// listened to; clicking an episode calls onBark. With activity, one thin lane per dog (and an
// Unknown lane) shows what the dog did, shaded by state, with a bridge between two dogs' lanes
// while they played; clicking a block calls onActivity. With behaviours, a last lane shows
// eating, digging and toileting segments; clicking one calls onBehaviour. With recording, a 4 px
// band under the segment bar is tinted by retention tier (hatched where not sorted yet).
import type {
  ActivityLanes,
  AudioMarkers,
  BehaviourSegment,
  Dog,
  Gap,
  Markers,
  RecordingActivity,
  TimelineSegment,
} from "@doggodash/shared/api";
import { type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  AUDIO_OFF_STATE_LABELS,
  BARK_KIND_COLORS,
  BARK_KIND_LABELS,
} from "../audio-label/labels.js";
import { CLASS_COLORS, CLASS_LABELS, OFF_STATE_LABELS } from "../events/labels.js";
import { TIER_COLOR_FALLBACKS, TIER_COLOR_VARS, TIER_LABELS } from "../storage/tier-style.js";
import styles from "./Timeline.module.css";
import {
  type ActivityBlock,
  activityBlockAt,
  activityBlockLabel,
  activityBlocks,
  activityBridges,
  activityLanes,
  GLYPH_MIN_PX,
  laneAtY,
  POSTURE_GLYPHS,
  stateColor,
} from "./timeline-activity-math.js";
import {
  audioOffSpans,
  audioOffStateAt,
  type BarkBlock,
  barkBlockAt,
  barkBlocks,
} from "./timeline-bark-math.js";
import {
  BEHAVIOUR_COLORS,
  type BehaviourBlock,
  behaviourBlockAt,
  behaviourBlockLabel,
  behaviourBlocks,
} from "./timeline-behaviour-math.js";
import {
  analyticsOffSpans,
  formatClock,
  type MarkerBlock,
  MINUTE_MS,
  markerAt,
  markerBlocks,
  offStateAt,
  type Span,
  spanBars,
  timelineBars,
  timelineTicks,
  timeToX,
  xToTime,
} from "./timeline-math.js";
import { recordingBandAt, recordingBands } from "./timeline-recording-math.js";

const HEIGHT = 64;
const BAR_TOP = 22;
const BAR_HEIGHT = 30;
/** The tier band sits in the gap between the segment bar and the first lane. */
const BAND_TOP = BAR_TOP + BAR_HEIGHT + 2;
const BAND_HEIGHT = 4;
const LANE_TOP = 60;
const LANE_HEIGHT = 12;
const HEIGHT_WITH_LANE = LANE_TOP + LANE_HEIGHT + 4;
const ACT_LANE_HEIGHT = 11;
const ACT_LANE_GAP = 2;
/** Rejected ("not a dog") episodes are drawn this faint. */
const REJECTED_ALPHA = 0.35;

export interface ScrubberProps {
  view: Span;
  segments: readonly TimelineSegment[];
  gaps: readonly Gap[];
  playheadMs: number | null;
  selection: Span | null;
  onSeek(t: number): void;
  /** Analytics markers: undefined hides the lane, null shows it empty (loading or failed). */
  markers?: Markers | null | undefined;
  /** "Now" for open tracks and coverage (default Date.now()). */
  nowMs?: number | undefined;
  onMarker?: ((block: MarkerBlock) => void) | undefined;
  /** Bark markers: undefined hides the bark lane, null shows it empty (loading or failed). */
  barks?: AudioMarkers | null | undefined;
  onBark?: ((block: BarkBlock) => void) | undefined;
  /** Activity lanes: undefined or null hides them (nothing to show). */
  activity?: ActivityLanes | null | undefined;
  dogs?: readonly Dog[] | undefined;
  onActivity?: ((block: ActivityBlock) => void) | undefined;
  /** Behaviour segments: undefined hides the behaviour lane, null shows it empty. */
  behaviours?: readonly BehaviourSegment[] | null | undefined;
  onBehaviour?: ((block: BehaviourBlock) => void) | undefined;
  /** Recording activity: the tier band under the segment bar; undefined or null hides it. */
  recording?: RecordingActivity | null | undefined;
}

function cssVar(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

/** Diagonal hatching over each bar, clipped to it. */
function hatch(
  ctx: CanvasRenderingContext2D,
  bars: readonly { x: number; width: number }[],
  top: number,
  height: number,
  color: string,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  for (const bar of bars) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(bar.x, top, bar.width, height);
    ctx.clip();
    for (let x = bar.x - height; x < bar.x + bar.width; x += 6) {
      ctx.moveTo(x, top + height);
      ctx.lineTo(x + height, top);
    }
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

export function Scrubber({
  view,
  segments,
  gaps,
  playheadMs,
  selection,
  onSeek,
  markers,
  nowMs,
  onMarker,
  barks,
  onBark,
  activity,
  dogs,
  onActivity,
  behaviours,
  onBehaviour,
  recording,
}: ScrubberProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [hoverLabel, setHoverLabel] = useState<string | null>(null);
  const dragging = useRef(false);
  const downLane = useRef<"marker" | "bark" | "activity" | "behaviour" | null>(null);

  const lane = markers !== undefined;
  const barkLane = barks !== undefined;
  const barkTop = lane ? HEIGHT_WITH_LANE : LANE_TOP;
  const markerBottom = barkLane ? barkTop + LANE_HEIGHT + 4 : lane ? HEIGHT_WITH_LANE : HEIGHT;
  const lanes = useMemo(
    () => (activity ? activityLanes(activity, dogs ?? []) : []),
    [activity, dogs],
  );
  const actTop = markerBottom;
  const actBottom =
    lanes.length > 0 ? actTop + lanes.length * (ACT_LANE_HEIGHT + ACT_LANE_GAP) + 2 : markerBottom;
  const behaviourLane = behaviours !== undefined;
  const behTop = actBottom;
  const height = behaviourLane ? behTop + LANE_HEIGHT + 4 : actBottom;
  const now = nowMs ?? Date.now();
  const blocks = useMemo(
    () => (markers ? markerBlocks(markers.tracks, view, width, now) : []),
    [markers, view, width, now],
  );
  const offSpans = useMemo(
    () => (markers ? analyticsOffSpans(markers.coverage, view, now) : []),
    [markers, view, now],
  );
  const barkBlockList = useMemo(
    () => (barks ? barkBlocks(barks.episodes, view, width, now) : []),
    [barks, view, width, now],
  );
  const audioOff = useMemo(
    () => (barks ? audioOffSpans(barks.coverage, view, now) : []),
    [barks, view, now],
  );

  const bands = useMemo(
    () => (recording ? recordingBands(recording.buckets, view, width) : []),
    [recording, view, width],
  );

  const behBlockList = useMemo(
    () => (behaviours ? behaviourBlocks(behaviours, view, width) : []),
    [behaviours, view, width],
  );

  const laneBlocks = useMemo(
    () => lanes.map((l) => activityBlocks(activity?.segments ?? [], l.dogId, view, width)),
    [lanes, activity, view, width],
  );
  const bridges = useMemo(
    () => (activity ? activityBridges(activity.interactions, lanes, view, width) : []),
    [activity, lanes, view, width],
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
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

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
    for (const band of bands) {
      const color = cssVar(canvas, TIER_COLOR_VARS[band.tier], TIER_COLOR_FALLBACKS[band.tier]);
      ctx.fillStyle = color;
      ctx.globalAlpha = band.summarised ? 1 : 0.4;
      ctx.fillRect(band.x, BAND_TOP, band.width, BAND_HEIGHT);
      ctx.globalAlpha = 1;
      if (!band.summarised) hatch(ctx, [band], BAND_TOP, BAND_HEIGHT, color);
    }
    // Gaps last, hatched, so they stay visible over neighbouring segments.
    hatch(
      ctx,
      bars.filter((bar) => bar.kind === "gap"),
      BAR_TOP,
      BAR_HEIGHT,
      colors.gap,
    );

    if (lane) {
      ctx.fillStyle = colors.track;
      ctx.fillRect(0, LANE_TOP, width, LANE_HEIGHT);
      hatch(ctx, spanBars(offSpans, view, width), LANE_TOP, LANE_HEIGHT, colors.text);
      for (const block of blocks) {
        ctx.fillStyle = CLASS_COLORS[block.class];
        ctx.fillRect(block.x, LANE_TOP + 1, block.width, LANE_HEIGHT - 2);
      }
    }

    if (barkLane) {
      ctx.fillStyle = colors.track;
      ctx.fillRect(0, barkTop, width, LANE_HEIGHT);
      hatch(ctx, spanBars(audioOff, view, width), barkTop, LANE_HEIGHT, colors.text);
      for (const block of barkBlockList) {
        ctx.globalAlpha = block.rejected ? REJECTED_ALPHA : 1;
        ctx.fillStyle = BARK_KIND_COLORS[block.kind];
        ctx.fillRect(block.x, barkTop + 1, block.width, LANE_HEIGHT - 2);
      }
      ctx.globalAlpha = 1;
    }

    if (lanes.length > 0) {
      const laneY = (i: number) => actTop + i * (ACT_LANE_HEIGHT + ACT_LANE_GAP);
      lanes.forEach((l, i) => {
        ctx.fillStyle = colors.track;
        ctx.fillRect(0, laneY(i), width, ACT_LANE_HEIGHT);
        for (const block of laneBlocks[i] ?? []) {
          ctx.fillStyle = stateColor(l.color, block.state);
          ctx.fillRect(block.x, laneY(i) + 1, block.width, ACT_LANE_HEIGHT - 2);
        }
      });
      // Playing: a bridge from the upper dog's lane to the lower one's, over the lanes between.
      ctx.fillStyle = colors.accent;
      ctx.globalAlpha = 0.7;
      for (const bridge of bridges) {
        const y0 = laneY(bridge.laneA) + ACT_LANE_HEIGHT / 2;
        const y1 = laneY(bridge.laneB) + ACT_LANE_HEIGHT / 2;
        const w = Math.max(2, Math.min(bridge.width, 3));
        ctx.fillRect(bridge.x, y0, w, y1 - y0);
        ctx.fillRect(bridge.x + bridge.width - w, y0, w, y1 - y0);
        ctx.fillRect(bridge.x, y0 - 1, bridge.width, 2);
        ctx.fillRect(bridge.x, y1 - 1, bridge.width, 2);
      }
      ctx.globalAlpha = 1;
      ctx.font = "9px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.fillStyle = colors.playhead;
      lanes.forEach((_, i) => {
        for (const block of laneBlocks[i] ?? []) {
          if (block.posture && block.width >= GLYPH_MIN_PX) {
            ctx.fillText(
              POSTURE_GLYPHS[block.posture],
              block.x + 2,
              laneY(i) + ACT_LANE_HEIGHT / 2 + 0.5,
            );
          }
        }
      });
      ctx.textBaseline = "top";
    }

    if (behaviourLane) {
      ctx.fillStyle = colors.track;
      ctx.fillRect(0, behTop, width, LANE_HEIGHT);
      for (const block of behBlockList) {
        ctx.fillStyle = BEHAVIOUR_COLORS[block.kind];
        ctx.fillRect(block.x, behTop + 1, block.width, LANE_HEIGHT - 2);
      }
    }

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
      const bottom =
        behaviourLane || lanes.length > 0
          ? height - 2
          : barkLane
            ? barkTop + LANE_HEIGHT
            : lane
              ? LANE_TOP + LANE_HEIGHT
              : BAR_TOP + BAR_HEIGHT + 6;
      ctx.fillRect(Math.round(timeToX(t, view, width)) - 1, BAR_TOP - 6, 2, bottom - BAR_TOP + 6);
    }
  }, [
    width,
    height,
    view,
    segments,
    gaps,
    playheadMs,
    selection,
    hoverMs,
    lane,
    blocks,
    offSpans,
    barkLane,
    barkTop,
    barkBlockList,
    audioOff,
    lanes,
    laneBlocks,
    bridges,
    actTop,
    behaviourLane,
    behTop,
    behBlockList,
    bands,
  ]);

  const pointAt = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  const timeAt = (e: PointerEvent<HTMLCanvasElement>) => xToTime(pointAt(e).x, view, width);
  const inBarkLane = (e: PointerEvent<HTMLCanvasElement>) =>
    barkLane && pointAt(e).y >= barkTop - 2 && pointAt(e).y < markerBottom;
  const inLane = (e: PointerEvent<HTMLCanvasElement>) =>
    lane && pointAt(e).y >= LANE_TOP - 2 && pointAt(e).y < markerBottom && !inBarkLane(e);
  const activityLaneAt = (e: PointerEvent<HTMLCanvasElement>) =>
    lanes.length > 0
      ? laneAtY(pointAt(e).y, actTop - 1, ACT_LANE_HEIGHT, ACT_LANE_GAP, lanes.length)
      : -1;
  const inBehaviourLane = (e: PointerEvent<HTMLCanvasElement>) =>
    behaviourLane && pointAt(e).y >= behTop - 2 && pointAt(e).y < height;
  const laneOf = (e: PointerEvent<HTMLCanvasElement>) =>
    inBehaviourLane(e)
      ? "behaviour"
      : activityLaneAt(e) >= 0
        ? "activity"
        : inBarkLane(e)
          ? "bark"
          : inLane(e)
            ? "marker"
            : null;

  const laneLabel = (e: PointerEvent<HTMLCanvasElement>): string | null => {
    const { y } = pointAt(e);
    if (bands.length > 0 && y >= BAND_TOP - 1 && y < BAND_TOP + BAND_HEIGHT + 1) {
      const band = recordingBandAt(bands, pointAt(e).x);
      if (band) {
        return `${TIER_LABELS[band.tier]} footage${band.summarised ? "" : " (not sorted yet)"}`;
      }
    }
    if (inBehaviourLane(e)) {
      const block = behaviourBlockAt(behBlockList, pointAt(e).x);
      if (!block) return "Behaviour";
      return behaviourBlockLabel(
        block,
        formatClock(block.startMs),
        (id) => dogs?.find((d) => d.id === id)?.name,
      );
    }
    const actIndex = activityLaneAt(e);
    if (actIndex >= 0) {
      const l = lanes[actIndex];
      const block = activityBlockAt(laneBlocks[actIndex] ?? [], pointAt(e).x);
      if (!l) return null;
      return block ? activityBlockLabel(block, l.label, formatClock(block.startMs)) : l.label;
    }
    if (inBarkLane(e)) {
      const { x } = pointAt(e);
      const bark = barkBlockAt(barkBlockList, x);
      if (bark) {
        const more = bark.episodeIds.length - 1;
        return `${BARK_KIND_LABELS[bark.kind]} from ${formatClock(bark.startMs)}${more > 0 ? ` (+${more} more)` : ""}`;
      }
      const state = audioOffStateAt(audioOff, xToTime(x, view, width));
      return state ? AUDIO_OFF_STATE_LABELS[state] : null;
    }
    if (!inLane(e)) return null;
    const { x } = pointAt(e);
    const block = markerAt(blocks, x);
    if (block) {
      const more = block.trackIds.length - 1;
      return `${CLASS_LABELS[block.class]} from ${formatClock(block.startMs)}${more > 0 ? ` (+${more} more)` : ""}`;
    }
    const state = offStateAt(offSpans, xToTime(x, view, width));
    return state ? OFF_STATE_LABELS[state] : null;
  };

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
        style={{ height }}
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
          downLane.current = laneOf(e);
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setHoverMs(timeAt(e));
        }}
        onPointerMove={(e) => {
          setHoverMs(timeAt(e));
          setHoverLabel(laneLabel(e));
        }}
        onPointerUp={(e) => {
          if (!dragging.current) return;
          dragging.current = false;
          const upLane = laneOf(e);
          const x = pointAt(e).x;
          const block =
            downLane.current === "marker" && upLane === "marker" ? markerAt(blocks, x) : null;
          const bark =
            downLane.current === "bark" && upLane === "bark" ? barkBlockAt(barkBlockList, x) : null;
          const actIndex = downLane.current === "activity" ? activityLaneAt(e) : -1;
          const actBlock = actIndex >= 0 ? activityBlockAt(laneBlocks[actIndex] ?? [], x) : null;
          const behBlock =
            downLane.current === "behaviour" && upLane === "behaviour"
              ? behaviourBlockAt(behBlockList, x)
              : null;
          if (behBlock && onBehaviour) onBehaviour(behBlock);
          else if (actBlock && onActivity) onActivity(actBlock);
          else if (block && onMarker) onMarker(block);
          else if (bark && onBark) onBark(bark);
          else onSeek(timeAt(e));
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
        onPointerLeave={() => {
          if (dragging.current) return;
          setHoverMs(null);
          setHoverLabel(null);
        }}
      />
      {hoverMs !== null && (
        <span className={styles["hover"]}>
          {formatClock(hoverMs)}
          {hoverLabel && ` · ${hoverLabel}`}
        </span>
      )}
    </div>
  );
}
