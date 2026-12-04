// Pure geometry of the zone editor. Polygons are stored normalised to the frame ([x, y], 0..1,
// origin top-left) so they survive any display size; the SVG draws them in the sub stream's
// pixel space (viewBox = frame size) so handles stay round.
import {
  type CameraSummary,
  type PoseLogEntry,
  type PtzState,
  ZONE_MAX_POINTS,
  ZONE_MIN_POINTS,
  type Zone,
  type ZonePoint,
  zonePolygonSchema,
} from "@doggodash/shared/api";

/** Points are rounded to this many decimals (0.0001 of a 640 px frame is 0.06 px). */
const DECIMALS = 4;
const SCALE = 10 ** DECIMALS;

/** Keyboard nudge of a selected point, and with Shift. */
export const NUDGE_STEP = 0.005;
export const NUDGE_STEP_LARGE = 0.05;

/** A click within this distance (normalised) of the first point closes the polygon. */
export const CLOSE_DISTANCE = 0.02;

export interface FrameSize {
  width: number;
  height: number;
}

export interface ClientRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function roundPoint([x, y]: readonly [number, number]): ZonePoint {
  return [Math.round(clamp01(x) * SCALE) / SCALE, Math.round(clamp01(y) * SCALE) / SCALE];
}

/** A pointer position inside an element's box, normalised and clamped to the frame. */
export function pointFromClient(clientX: number, clientY: number, rect: ClientRect): ZonePoint {
  if (rect.width <= 0 || rect.height <= 0) return [0, 0];
  return roundPoint([(clientX - rect.left) / rect.width, (clientY - rect.top) / rect.height]);
}

/** The frame the zones are drawn on: the sub stream (what the daemon analyses), else 16:9. */
export function frameSize(camera: Pick<CameraSummary, "streams">): FrameSize {
  const stream =
    camera.streams.find((s) => s.kind === "sub" && s.width && s.height) ??
    camera.streams.find((s) => s.width && s.height);
  if (stream?.width && stream.height) return { width: stream.width, height: stream.height };
  return { width: 640, height: 360 };
}

/** SVG `points` attribute in frame pixels. */
export function svgPoints(points: readonly ZonePoint[], frame: FrameSize): string {
  return points.map(([x, y]) => `${x * frame.width},${y * frame.height}`).join(" ");
}

/** Twice the signed area (shoelace); positive when the points run clockwise on screen. */
export function doubledArea(points: readonly ZonePoint[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i] as ZonePoint;
    const [x2, y2] = points[(i + 1) % points.length] as ZonePoint;
    sum += x1 * y2 - x2 * y1;
  }
  return sum;
}

/** Area as a fraction of the frame. */
export function polygonArea(points: readonly ZonePoint[]): number {
  return Math.abs(doubledArea(points)) / 2;
}

function cross(o: ZonePoint, a: ZonePoint, b: ZonePoint): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function onSegment(p: ZonePoint, q: ZonePoint, r: ZonePoint): boolean {
  return (
    Math.min(p[0], r[0]) <= q[0] &&
    q[0] <= Math.max(p[0], r[0]) &&
    Math.min(p[1], r[1]) <= q[1] &&
    q[1] <= Math.max(p[1], r[1])
  );
}

/** Whether segments ab and cd touch or cross (collinear overlaps included). */
export function segmentsIntersect(a: ZonePoint, b: ZonePoint, c: ZonePoint, d: ZonePoint): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (d1 === 0 && onSegment(c, a, d)) return true;
  if (d2 === 0 && onSegment(c, b, d)) return true;
  if (d3 === 0 && onSegment(a, c, b)) return true;
  if (d4 === 0 && onSegment(a, d, b)) return true;
  return false;
}

/** Whether two non-adjacent edges of the closed polygon touch or cross. */
export function selfIntersects(points: readonly ZonePoint[]): boolean {
  const n = points.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = points[i] as ZonePoint;
    const b = points[(i + 1) % n] as ZonePoint;
    for (let j = i + 2; j < n; j++) {
      // The last edge shares its end with the first edge's start.
      if (i === 0 && j === n - 1) continue;
      const c = points[j] as ZonePoint;
      const d = points[(j + 1) % n] as ZonePoint;
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

/** Why the polygon cannot be saved, or null. The server applies zonePolygonSchema too. */
export function polygonProblem(points: readonly ZonePoint[]): string | null {
  if (points.length < ZONE_MIN_POINTS) return `Draw at least ${ZONE_MIN_POINTS} points.`;
  if (points.length > ZONE_MAX_POINTS) return `A zone has at most ${ZONE_MAX_POINTS} points.`;
  if (selfIntersects(points)) return "The edges of the zone must not cross.";
  if (!zonePolygonSchema.safeParse(points).success) return "The zone must enclose an area.";
  return null;
}

/** Midpoint of the edge from point i to the next one (wrapping). */
export function edgeMidpoint(points: readonly ZonePoint[], i: number): ZonePoint {
  const a = points[i] as ZonePoint;
  const b = points[(i + 1) % points.length] as ZonePoint;
  return roundPoint([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
}

/** Insert a point after index i (i = -1 inserts first); unchanged at ZONE_MAX_POINTS. */
export function insertPoint(
  points: readonly ZonePoint[],
  i: number,
  point: readonly [number, number],
): ZonePoint[] {
  if (points.length >= ZONE_MAX_POINTS) return [...points];
  const next = [...points];
  next.splice(i + 1, 0, roundPoint(point));
  return next;
}

export function movePoint(
  points: readonly ZonePoint[],
  i: number,
  point: readonly [number, number],
): ZonePoint[] {
  if (i < 0 || i >= points.length) return [...points];
  return points.map((p, j) => (j === i ? roundPoint(point) : p));
}

export function nudgePoint(
  points: readonly ZonePoint[],
  i: number,
  dx: number,
  dy: number,
): ZonePoint[] {
  const p = points[i];
  if (!p) return [...points];
  return movePoint(points, i, [p[0] + dx, p[1] + dy]);
}

/** Remove point i; a polygon keeps at least ZONE_MIN_POINTS. */
export function removePoint(points: readonly ZonePoint[], i: number): ZonePoint[] {
  if (points.length <= ZONE_MIN_POINTS || i < 0 || i >= points.length) return [...points];
  return points.filter((_, j) => j !== i);
}

/** While drawing: does a click at `point` close the polygon (near the first point)? */
export function closesPolygon(points: readonly ZonePoint[], point: ZonePoint): boolean {
  const first = points[0];
  if (!first || points.length < ZONE_MIN_POINTS) return false;
  return Math.hypot(first[0] - point[0], first[1] - point[1]) <= CLOSE_DISTANCE;
}

/** Arrow key -> nudge direction, or null for other keys. */
export function arrowDelta(key: string, large: boolean): [number, number] | null {
  const step = large ? NUDGE_STEP_LARGE : NUDGE_STEP;
  switch (key) {
    case "ArrowLeft":
      return [-step, 0];
    case "ArrowRight":
      return [step, 0];
    case "ArrowUp":
      return [0, -step];
    case "ArrowDown":
      return [0, step];
    default:
      return null;
  }
}

/** Zones drawn for this preset (null = a camera without PTZ, where zones apply at any pose). */
export function zonesForPreset(zones: readonly Zone[], presetId: number | null): Zone[] {
  return zones.filter((z) => z.presetId === presetId);
}

/**
 * Where a PTZ camera points, as far as zones are concerned. Zones belong to presets, so they can
 * only be edited while the camera rests on one. The server's verdict is the newest pose log
 * entry: startup and move_end carry the preset the camera stopped at (null off-preset);
 * goto_preset and move_start mean it is (about to be) moving.
 *
 * The PTZ state learns the new position from the ptz.stopped event before the pose log is
 * refetched; while the newest entry's position disagrees with it the log is stale, so the
 * camera counts as still settling rather than showing the previous preset's zones.
 */
/** Largest per-axis difference between two readings of one resting position. */
export const POSE_EPSILON = 0.02;

export type PresetPose =
  | { kind: "unknown" }
  | { kind: "moving" }
  | { kind: "off_preset" }
  | { kind: "preset"; presetId: number; name: string };

export function presetPose(
  ptz: Pick<PtzState, "moving" | "presets" | "position"> | undefined,
  poseLog: readonly PoseLogEntry[] | undefined,
): PresetPose {
  if (!ptz || !poseLog) return { kind: "unknown" };
  if (ptz.moving) return { kind: "moving" };
  const latest = poseLog[0];
  if (!latest) return { kind: "off_preset" };
  if (latest.event !== "startup" && latest.event !== "move_end") {
    return latest.event === "goto_preset" || latest.event === "move_start"
      ? { kind: "moving" }
      : { kind: "off_preset" };
  }
  const logged = latest.position;
  const now = ptz.position;
  if (
    logged &&
    now &&
    Math.max(
      Math.abs(logged.pan - now.pan),
      Math.abs(logged.tilt - now.tilt),
      Math.abs(logged.zoom - now.zoom),
    ) > POSE_EPSILON
  ) {
    return { kind: "moving" };
  }
  if (latest.presetId === null) return { kind: "off_preset" };
  const preset = ptz.presets.find((p) => p.id === latest.presetId);
  if (!preset) return { kind: "off_preset" };
  return { kind: "preset", presetId: preset.id, name: preset.name };
}
