// Zone editor (camera page, Analytics tab). Zones belong to a PTZ preset: the editor shows a sub
// stream snapshot of the preset the camera rests on, with that preset's zones drawn over it as
// SVG polygons in normalised coordinates. While the camera moves or rests off-preset it refuses
// to edit ("go to a preset first"). Cameras without PTZ have zones with presetId null.
// Deleting a zone is a soft delete on the server: tracks keep their zone history.
import {
  apiPath,
  apiRoutes,
  type CameraSummary,
  DETECTION_CLASSES,
  type DetectionClass,
  ZONE_MAX_POINTS,
  ZONE_MIN_POINTS,
  type Zone,
  type ZoneCreateRequest,
  type ZoneKind,
  type ZonePatch,
  type ZonePoint,
} from "@doggodash/shared/api";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useId,
  useRef,
  useState,
} from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { poseLogQuery, ptzApi, ptzStateQuery } from "../../api/queries.js";
import { ClassChecks } from "../settings/AnalyticsFields.js";
import styles from "./Camera.module.css";
import {
  arrowDelta,
  closesPolygon,
  edgeMidpoint,
  type FrameSize,
  frameSize,
  insertPoint,
  movePoint,
  nudgePoint,
  pointFromClient,
  polygonArea,
  polygonProblem,
  presetPose,
  removePoint,
  svgPoints,
  zonesForPreset,
} from "./zone-geometry.js";

export const zoneKeys = {
  zones: (cameraId: string) => ["analytics", "zones", cameraId] as const,
};

export const zonesQuery = (cameraId: string) =>
  queryOptions({
    queryKey: zoneKeys.zones(cameraId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.analytics.zones, { params: { cameraId }, signal }),
  });

export interface ZoneDraft {
  /** null for a zone that is not saved yet. */
  id: number | null;
  name: string;
  kind: ZoneKind;
  inertia: number;
  /** null: every analysed class. */
  classes: DetectionClass[] | null;
  enabled: boolean;
  polygon: ZonePoint[];
}

/** A new zone starts as a rectangle in the middle of the picture. */
export function newZoneDraft(): ZoneDraft {
  return {
    id: null,
    name: "",
    kind: "include",
    inertia: 3,
    classes: null,
    enabled: true,
    polygon: [
      [0.25, 0.25],
      [0.75, 0.25],
      [0.75, 0.75],
      [0.25, 0.75],
    ],
  };
}

export function draftFromZone(zone: Zone): ZoneDraft {
  return {
    id: zone.id,
    name: zone.name,
    kind: zone.kind,
    inertia: zone.inertia,
    classes: zone.classes ? [...zone.classes] : null,
    enabled: zone.enabled,
    polygon: zone.polygon.map(([x, y]) => [x, y] as ZonePoint),
  };
}

const samePolygon = (a: readonly ZonePoint[], b: readonly ZonePoint[]) =>
  a.length === b.length && a.every((p, i) => p[0] === b[i]?.[0] && p[1] === b[i]?.[1]);

const sameClasses = (a: readonly DetectionClass[] | null, b: readonly DetectionClass[] | null) =>
  a === null || b === null ? a === b : a.length === b.length && a.every((c, i) => b[i] === c);

/** The fields of the draft that differ from the saved zone, or null. */
export function zoneDraftPatch(zone: Zone, draft: ZoneDraft): ZonePatch | null {
  const patch: ZonePatch = {};
  const name = draft.name.trim();
  if (name !== zone.name) patch.name = name;
  if (draft.kind !== zone.kind) patch.kind = draft.kind;
  if (!samePolygon(zone.polygon, draft.polygon)) patch.polygon = draft.polygon;
  if (draft.inertia !== zone.inertia) patch.inertia = draft.inertia;
  if (!sameClasses(zone.classes, draft.classes)) patch.classes = draft.classes;
  if (draft.enabled !== zone.enabled) patch.enabled = draft.enabled;
  return Object.keys(patch).length > 0 ? patch : null;
}

export function zoneCreateBody(draft: ZoneDraft, presetId: number | null): ZoneCreateRequest {
  return {
    presetId,
    name: draft.name.trim(),
    kind: draft.kind,
    polygon: draft.polygon,
    inertia: draft.inertia,
    classes: draft.classes,
    enabled: draft.enabled,
  };
}

/** Why the draft cannot be saved, or null. */
export function draftProblem(draft: ZoneDraft): string | null {
  const name = draft.name.trim();
  if (name === "") return "Give the zone a name.";
  if (name.length > 64) return "The name is too long (64 characters at most).";
  if (!Number.isInteger(draft.inertia) || draft.inertia < 1 || draft.inertia > 30) {
    return "Frames to enter must be a whole number from 1 to 30.";
  }
  if (draft.classes !== null && draft.classes.length === 0) {
    return "Pick at least one class, or all classes.";
  }
  return polygonProblem(draft.polygon);
}

const KIND_LABEL: Record<ZoneKind, string> = {
  include: "Watch area",
  exclude: "Ignore area",
};

export function ZoneEditor({ camera }: { camera: CameraSummary }) {
  if (!camera.ptz.available)
    return <PresetZones camera={camera} presetId={null} presetName={null} />;
  return <PtzZoneEditor camera={camera} />;
}

/** Decides from the PTZ state and pose log whether the camera rests on a preset. */
function PtzZoneEditor({ camera }: { camera: CameraSummary }) {
  const ptz = useQuery(ptzStateQuery(camera.id));
  const log = useQuery(poseLogQuery(camera.id));
  const goto = useMutation({
    mutationFn: (presetId: number) => ptzApi.gotoPreset(camera.id, presetId),
  });

  if (ptz.isError || log.isError) {
    return (
      <p className={styles["message"]} role="alert">
        Could not read the camera position: {errorMessage(ptz.error ?? log.error)}
      </p>
    );
  }
  const pose = presetPose(ptz.data, log.data);
  switch (pose.kind) {
    case "unknown":
      return <p className={styles["message"]}>Loading the camera position…</p>;
    case "moving":
      return (
        <p className={styles["refusal"]} role="status">
          The camera is moving. Zones can be edited once it rests on a preset.
        </p>
      );
    case "off_preset": {
      const presets = ptz.data?.presets ?? [];
      return (
        <div className={styles["refusal"]} role="status">
          <p>
            <strong>Go to a preset first.</strong> Zones belong to a preset and the camera is not
            resting on one, so the picture would not match the zones.
          </p>
          {presets.length === 0 ? (
            <p>Save a preset in the pan, tilt and zoom panel, then draw its zones.</p>
          ) : (
            <div className={styles["toolbar"]}>
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => goto.mutate(p.id)}
                  disabled={goto.isPending}
                >
                  Go to {p.name}
                </button>
              ))}
            </div>
          )}
          {goto.isError && (
            <p role="alert" className={styles["problem"]}>
              {errorMessage(goto.error)}
            </p>
          )}
        </div>
      );
    }
    case "preset":
      // Keyed by preset: moving to another preset drops any unsaved draft of the old one.
      return (
        <PresetZones
          key={pose.presetId}
          camera={camera}
          presetId={pose.presetId}
          presetName={pose.name}
        />
      );
  }
}

function PresetZones({
  camera,
  presetId,
  presetName,
}: {
  camera: CameraSummary;
  presetId: number | null;
  presetName: string | null;
}) {
  const cameraId = camera.id;
  const client = useQueryClient();
  const zones = useQuery(zonesQuery(cameraId));
  const [draft, setDraft] = useState<ZoneDraft | null>(null);
  /** While drawing a new outline: the outline to restore on cancel. */
  const [drawing, setDrawing] = useState<{ previous: ZonePoint[] } | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mountedMs] = useState(() => Date.now());
  const [refresh, setRefresh] = useState(0);
  const frame = frameSize(camera);

  const here = zones.data ? zonesForPreset(zones.data, presetId) : [];
  const elsewhere = zones.data ? zones.data.length - here.length : 0;
  const saved = draft?.id == null ? undefined : here.find((z) => z.id === draft.id);
  const patch = saved && draft ? zoneDraftPatch(saved, draft) : null;
  const problem = draft ? draftProblem(draft) : null;

  const close = () => {
    setDraft(null);
    setDrawing(null);
    setSelected(null);
    setError(null);
  };
  const onMutationError = (e: unknown) => setError(errorMessage(e));
  const invalidate = () => client.invalidateQueries({ queryKey: zoneKeys.zones(cameraId) });

  const save = useMutation({
    mutationFn: (d: ZoneDraft) =>
      d.id === null
        ? apiRequest(apiRoutes.analytics.createZone, {
            params: { cameraId },
            body: zoneCreateBody(d, presetId),
          })
        : apiRequest(apiRoutes.analytics.patchZone, {
            params: { cameraId, zoneId: d.id },
            body: patch ?? {},
          }),
    onSuccess: () => {
      close();
      return invalidate();
    },
    onError: onMutationError,
  });
  const remove = useMutation({
    mutationFn: (zoneId: number) =>
      apiRequest(apiRoutes.analytics.deleteZone, { params: { cameraId, zoneId } }),
    onSuccess: () => {
      close();
      return invalidate();
    },
    onError: onMutationError,
  });

  const update = (fn: (d: ZoneDraft) => ZoneDraft) => setDraft((d) => (d ? fn(d) : d));
  const setPolygon = (fn: (points: ZonePoint[]) => ZonePoint[]) =>
    update((d) => ({ ...d, polygon: fn(d.polygon) }));

  const startDraft = (d: ZoneDraft) => {
    setError(null);
    setSelected(null);
    setDrawing(null);
    setDraft(d);
  };

  const snapshotUrl = apiPath(
    apiRoutes.live.snapshot.path,
    { cameraId },
    {
      v: `${mountedMs}-${refresh}`,
    },
  );

  return (
    <div className={styles["zones"]}>
      <div className={styles["toolbar"]}>
        <span>
          {presetName === null ? (
            "Zones apply at any position of this camera."
          ) : (
            <>
              Zones of preset <strong>{presetName}</strong>
            </>
          )}
        </span>
        <span className={styles["spacer"]} />
        <button type="button" onClick={() => setRefresh((n) => n + 1)}>
          Refresh picture
        </button>
      </div>

      <ZoneCanvas
        cameraName={camera.name}
        snapshotUrl={snapshotUrl}
        frame={frame}
        zones={here}
        draft={draft}
        drawing={drawing !== null}
        selected={selected}
        onSelect={setSelected}
        onAddPoint={(p) => setPolygon((points) => insertPoint(points, points.length - 1, p))}
        onFinishDrawing={() => setDrawing(null)}
        onMovePoint={(i, p) => setPolygon((points) => movePoint(points, i, p))}
        onNudgePoint={(i, dx, dy) => setPolygon((points) => nudgePoint(points, i, dx, dy))}
        onInsertPoint={(i, p) => setPolygon((points) => insertPoint(points, i, p))}
        onRemovePoint={(i) => {
          setPolygon((points) => removePoint(points, i));
          setSelected(null);
        }}
      />

      {zones.isError && (
        <p role="alert" className={styles["problem"]}>
          Could not load zones: {errorMessage(zones.error)}
        </p>
      )}
      {error && (
        <p role="alert" className={styles["problem"]}>
          {error}
        </p>
      )}

      {draft ? (
        <form
          className={styles["zoneForm"]}
          aria-label={draft.id === null ? "New zone" : `Edit zone ${saved?.name ?? ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem && !drawing && (draft.id === null || patch)) save.mutate(draft);
          }}
        >
          <div className={styles["outlineTools"]}>
            {drawing ? (
              <>
                <span>Click the picture to add points; click the first point to finish.</span>
                <button
                  type="button"
                  onClick={() => setPolygon((points) => points.slice(0, -1))}
                  disabled={draft.polygon.length === 0}
                >
                  Undo point
                </button>
                <button
                  type="button"
                  onClick={() => setDrawing(null)}
                  disabled={draft.polygon.length < ZONE_MIN_POINTS}
                >
                  Finish outline
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const previous = drawing.previous;
                    setPolygon(() => previous);
                    setDrawing(null);
                  }}
                >
                  Cancel drawing
                </button>
              </>
            ) : (
              <>
                <span>
                  Drag the corners; drag a small dot to add a corner. Arrow keys move the selected
                  corner, Delete removes it.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setDrawing({ previous: draft.polygon });
                    setSelected(null);
                    setPolygon(() => []);
                  }}
                >
                  Redraw outline
                </button>
                <button
                  type="button"
                  disabled={selected === null || draft.polygon.length <= ZONE_MIN_POINTS}
                  onClick={() => {
                    if (selected === null) return;
                    setPolygon((points) => removePoint(points, selected));
                    setSelected(null);
                  }}
                >
                  Remove corner
                </button>
              </>
            )}
          </div>
          <p className={styles["meta"]}>
            {draft.polygon.length} of at most {ZONE_MAX_POINTS} corners,{" "}
            {(polygonArea(draft.polygon) * 100).toFixed(1)}% of the picture
          </p>

          <div className={styles["zoneFields"]}>
            <label>
              Name
              <input
                type="text"
                maxLength={64}
                value={draft.name}
                onChange={(e) => {
                  const name = e.target.value;
                  update((d) => ({ ...d, name }));
                }}
              />
            </label>
            <label>
              Frames inside before entering (1-30)
              <input
                type="number"
                min={1}
                max={30}
                step={1}
                value={Number.isFinite(draft.inertia) ? draft.inertia : ""}
                onChange={(e) => {
                  const inertia = e.target.value === "" ? Number.NaN : Number(e.target.value);
                  update((d) => ({ ...d, inertia }));
                }}
              />
            </label>
          </div>

          <fieldset className={styles["choices"]}>
            <legend>Kind</legend>
            {(["include", "exclude"] as const).map((kind) => (
              <label key={kind}>
                <input
                  type="radio"
                  name="zone-kind"
                  checked={draft.kind === kind}
                  onChange={() => update((d) => ({ ...d, kind }))}
                />{" "}
                {KIND_LABEL[kind]}{" "}
                <span className={styles["meta"]}>
                  {kind === "include"
                    ? "(events note when something enters it)"
                    : "(detections inside are ignored)"}
                </span>
              </label>
            ))}
          </fieldset>
          <p className={styles["meta"]}>
            Ignore areas also apply to the small-dog search on the full-resolution stream: draw one
            over a statue, ornament or toy that keeps being mistaken for a small dog.
          </p>

          <label className={styles["check"]}>
            <input
              type="checkbox"
              checked={draft.classes === null}
              onChange={(e) => {
                const all = e.target.checked;
                update((d) => ({ ...d, classes: all ? null : [...DETECTION_CLASSES] }));
              }}
            />{" "}
            Applies to every detected class
          </label>
          {draft.classes !== null && (
            <ClassChecks
              legend="Applies to"
              value={draft.classes}
              onChange={(classes) => update((d) => ({ ...d, classes }))}
            />
          )}
          <label className={styles["check"]}>
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => {
                const enabled = e.target.checked;
                update((d) => ({ ...d, enabled }));
              }}
            />{" "}
            Active
          </label>

          {problem && !drawing && <p className={styles["problem"]}>{problem}</p>}
          <div className={styles["toolbar"]}>
            <button
              type="submit"
              className="primary"
              disabled={
                problem !== null ||
                drawing !== null ||
                (draft.id !== null && !patch) ||
                save.isPending
              }
            >
              {draft.id === null ? "Create zone" : "Save zone"}
            </button>
            <button type="button" onClick={close}>
              Cancel
            </button>
            {draft.id !== null && (
              <button
                type="button"
                className="danger"
                disabled={remove.isPending}
                onClick={() => {
                  const id = draft.id;
                  if (id !== null && window.confirm(`Delete zone "${saved?.name ?? ""}"?`)) {
                    remove.mutate(id);
                  }
                }}
              >
                Delete zone
              </button>
            )}
          </div>
        </form>
      ) : (
        <div className={styles["zoneListBox"]}>
          {zones.isPending && <p className={styles["message"]}>Loading zones…</p>}
          {zones.data && here.length === 0 && (
            <p className={styles["message"]}>
              No zones {presetName === null ? "yet" : "on this preset yet"}.
            </p>
          )}
          {here.length > 0 && (
            <ul className={styles["zoneList"]}>
              {here.map((z) => (
                <li key={z.id}>
                  <i className={styles["swatch"]} data-kind={z.kind} />
                  <span>{z.name}</span>
                  <span className={styles["meta"]}>
                    {KIND_LABEL[z.kind]}
                    {z.enabled ? "" : ", inactive"}
                  </span>
                  <span className={styles["spacer"]} />
                  <button type="button" onClick={() => startDraft(draftFromZone(z))}>
                    Edit {z.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className={styles["toolbar"]}>
            <button type="button" className="primary" onClick={() => startDraft(newZoneDraft())}>
              New zone
            </button>
            {elsewhere > 0 && (
              <span className={styles["meta"]}>
                {elsewhere} {elsewhere === 1 ? "zone belongs" : "zones belong"} to other presets.
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface ZoneCanvasProps {
  cameraName: string;
  snapshotUrl: string;
  frame: FrameSize;
  /** Saved zones of this preset; the one being edited is drawn from the draft instead. */
  zones: readonly Zone[];
  draft: ZoneDraft | null;
  drawing: boolean;
  selected: number | null;
  onSelect: (i: number | null) => void;
  onAddPoint: (p: ZonePoint) => void;
  onFinishDrawing: () => void;
  onMovePoint: (i: number, p: ZonePoint) => void;
  onNudgePoint: (i: number, dx: number, dy: number) => void;
  /** Insert p after corner i. */
  onInsertPoint: (i: number, p: ZonePoint) => void;
  onRemovePoint: (i: number) => void;
}

function ZoneCanvas(props: ZoneCanvasProps) {
  const { frame, draft, drawing, selected } = props;
  const svgRef = useRef<SVGSVGElement>(null);
  const dragging = useRef<number | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const hatchId = useId();
  const handleR = frame.width * 0.012;
  const hatch = frame.width / 80;

  const toPoint = (e: { clientX: number; clientY: number }): ZonePoint | null => {
    const svg = svgRef.current;
    return svg ? pointFromClient(e.clientX, e.clientY, svg.getBoundingClientRect()) : null;
  };
  const capture = (e: ReactPointerEvent) => {
    try {
      svgRef.current?.setPointerCapture?.(e.pointerId);
    } catch {
      // Not every pointer can be captured (e.g. synthetic events); dragging still works.
    }
  };
  const endDrag = () => {
    dragging.current = null;
  };

  const onKey = (i: number) => (e: ReactKeyboardEvent) => {
    const delta = arrowDelta(e.key, e.shiftKey);
    if (delta) {
      e.preventDefault();
      props.onNudgePoint(i, delta[0], delta[1]);
    } else if ((e.key === "Delete" || e.key === "Backspace") && !drawing) {
      e.preventDefault();
      props.onRemovePoint(i);
    }
  };

  const points = draft?.polygon ?? [];
  return (
    <div
      className={styles["canvas"]}
      style={{ aspectRatio: `${frame.width} / ${frame.height}` }}
      data-drawing={drawing ? "" : undefined}
    >
      <img
        src={props.snapshotUrl}
        alt={`Current view of ${props.cameraName}`}
        onError={() => setImageFailed(true)}
        onLoad={() => setImageFailed(false)}
      />
      {imageFailed && <p className={styles["canvasNote"]}>No picture from the camera right now.</p>}
      {/* biome-ignore lint/a11y/useSemanticElements: an <svg> cannot be a <fieldset> */}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${frame.width} ${frame.height}`}
        role="group"
        aria-label="Zone outline"
        // Enter on a corner finishes a drawn outline (keys bubble up from the corners).
        onKeyDown={(e) => {
          if (e.key === "Enter" && drawing && points.length >= ZONE_MIN_POINTS) {
            e.preventDefault();
            props.onFinishDrawing();
          }
        }}
        onClick={(e) => {
          if (!drawing || !draft) return;
          const p = toPoint(e);
          if (!p) return;
          if (closesPolygon(points, p)) props.onFinishDrawing();
          else if (points.length < ZONE_MAX_POINTS) props.onAddPoint(p);
        }}
        onPointerMove={(e) => {
          const i = dragging.current;
          if (i === null) return;
          const p = toPoint(e);
          if (p) props.onMovePoint(i, p);
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        <defs>
          <pattern
            id={hatchId}
            width={hatch}
            height={hatch}
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1={0} y1={0} x2={0} y2={hatch} stroke="var(--danger)" strokeWidth={hatch / 3} />
          </pattern>
        </defs>
        {props.zones
          .filter((z) => z.id !== draft?.id)
          .map((z) => (
            <polygon
              key={z.id}
              points={svgPoints(z.polygon, frame)}
              className={styles["zone"]}
              data-kind={z.kind}
              data-enabled={z.enabled ? "" : undefined}
              data-zone-id={z.id}
              fill={z.kind === "exclude" ? `url(#${hatchId})` : undefined}
            >
              <title>{z.name}</title>
            </polygon>
          ))}
        {draft &&
          (drawing ? (
            <polyline points={svgPoints(points, frame)} className={styles["draftLine"]} />
          ) : (
            <polygon
              points={svgPoints(points, frame)}
              className={styles["draft"]}
              data-kind={draft.kind}
            />
          ))}
        {draft &&
          !drawing &&
          points.length < ZONE_MAX_POINTS &&
          points.map((_, i) => {
            const [mx, my] = edgeMidpoint(points, i);
            return (
              <circle
                // biome-ignore lint/suspicious/noArrayIndexKey: corners have no identity but their index
                key={`m${i}`}
                cx={mx * frame.width}
                cy={my * frame.height}
                r={handleR * 0.7}
                className={styles["midpoint"]}
                data-testid="zone-midpoint"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  props.onInsertPoint(i, [mx, my]);
                  props.onSelect(i + 1);
                  dragging.current = i + 1;
                  capture(e);
                }}
              />
            );
          })}
        {draft &&
          points.map(([x, y], i) => (
            // biome-ignore lint/a11y/useSemanticElements: an SVG handle cannot be a <button>
            <circle
              // biome-ignore lint/suspicious/noArrayIndexKey: corners have no identity but their index
              key={`p${i}`}
              cx={x * frame.width}
              cy={y * frame.height}
              r={handleR}
              className={styles["handle"]}
              data-selected={selected === i ? "" : undefined}
              role="button"
              tabIndex={0}
              aria-label={`Corner ${i + 1}`}
              aria-pressed={selected === i}
              onFocus={() => props.onSelect(i)}
              onKeyDown={onKey(i)}
              onClick={(e) => {
                e.stopPropagation();
                if (drawing && i === 0 && points.length >= ZONE_MIN_POINTS) {
                  props.onFinishDrawing();
                }
              }}
              onPointerDown={(e) => {
                if (drawing) return;
                e.stopPropagation();
                props.onSelect(i);
                dragging.current = i;
                capture(e);
              }}
            />
          ))}
      </svg>
    </div>
  );
}
