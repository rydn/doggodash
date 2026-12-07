// Crop labelling page (/identity/label): a grid of track crops labelled from the keyboard
// (label-keys.ts): 1-9 a dog, 0 not our dog, u unsure, b bad crop, Shift+digit the whole track,
// y/s/t/o posture, Backspace clear, z undo, Enter next page, ? help. Labels are optimistic and
// roll back on error; held-out crops refuse every key. On phones the tiles are tap-to-select, the
// identity buttons sit in a sticky bottom bar, and filters and the secondary actions (posture,
// clear, paging) open in sheets.
import {
  type Crop,
  type CropLabel,
  type CropPrediction,
  type Dog,
  defaultIdentitySettings,
  type Lighting,
  type Posture,
} from "@doggodash/shared/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, errorMessage } from "../../api/client.js";
import { dogsById, dogsQuery, galleryQuery, keyedDogs } from "../../api/dogs.js";
import { queryKeys } from "../../api/keys.js";
import { camerasQuery } from "../../api/queries.js";
import { Button, cx, IconButton, SegmentedControl, Sheet } from "../../components/ui/index.js";
import { settingsQuery } from "../settings/index.js";
import styles from "./IdentityLabel.module.css";
import {
  allLabelled,
  galleryProgress,
  type IdentityChoice,
  type KeyAction,
  keyAction,
  labelRequest,
  mergePage,
  moveFocus,
  pushUndo,
  recordSession,
  type SessionLabels,
  sessionCounts,
  setCropLabel,
  type UndoEntry,
  undoBatch,
  withIdentity,
  withPosture,
} from "./label-keys.js";
import {
  type CropFilters,
  cropApi,
  cropImageUrl,
  cropPageQuery,
  DEFAULT_FILTERS,
} from "./queries.js";

export const HELD_OUT_MESSAGE = "held-out week: label it on the review page";

const POSTURE_BUTTONS = [
  { key: "y", posture: "lying", text: "Lying" },
  { key: "s", posture: "sitting", text: "Sitting" },
  { key: "t", posture: "standing", text: "Standing" },
  { key: "o", posture: "other", text: "Other posture" },
] as const;

const IDENTITY_TEXT = {
  not_ours: "Not our dog",
  unsure: "Unsure",
  bad_crop: "Bad crop",
} as const;

function dogStyle(color: string | undefined): CSSProperties | undefined {
  return color ? ({ "--dog": color } as CSSProperties) : undefined;
}

function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "SELECT" ||
    target.tagName === "TEXTAREA" ||
    // A segmented control's arrow keys move between its own segments.
    target.closest('[role="radiogroup"]') !== null
  );
}

type PostureValue = Posture | "none";

const POSTURE_OPTIONS: { value: PostureValue; label: string }[] = [
  { value: "none", label: "None" },
  ...POSTURE_BUTTONS.map((b) => ({ value: b.posture, label: b.text.replace(" posture", "") })),
];

/** How many filters differ from the defaults (the filter button's count). */
function activeFilterCount(filters: CropFilters): number {
  return [
    filters.cameraId !== undefined,
    filters.lighting !== undefined,
    filters.fromDay !== undefined,
    filters.toDay !== undefined,
    filters.status !== DEFAULT_FILTERS.status,
    filters.order !== DEFAULT_FILTERS.order,
  ].filter(Boolean).length;
}

/** A short message for a failed label write. */
export function labelErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "held_out_span") return HELD_OUT_MESSAGE;
    if (error.code === "archived_dog") return "That dog is archived.";
    if (error.code === "unknown_dog") return "That dog no longer exists; reload the page.";
    if (error.code === "not_found") return "The crop no longer exists.";
  }
  return `Could not save the label: ${errorMessage(error)}`;
}

/** The number of grid columns as laid out (CSS decides; 4 when it cannot be measured). */
function measureColumns(grid: HTMLElement | null): number {
  if (!grid) return 4;
  const template = getComputedStyle(grid).gridTemplateColumns;
  const n = template ? template.split(" ").filter(Boolean).length : 0;
  return n > 0 ? n : 4;
}

export function IdentityLabelPage() {
  const client = useQueryClient();
  const cameras = useQuery(camerasQuery());
  const dogs = useQuery(dogsQuery());
  const gallery = useQuery(galleryQuery());
  const settings = useQuery(settingsQuery());

  const [filters, setFilters] = useState<CropFilters>(DEFAULT_FILTERS);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [seq, setSeq] = useState(0);
  const page = useQuery(cropPageQuery(filters, cursor, seq));
  const pageKey = JSON.stringify([filters, cursor, seq]);

  const [tiles, setTiles] = useState<{ key: string; crops: Crop[] }>({ key: "", crops: [] });
  const [focus, setFocus] = useState(0);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [session, setSession] = useState<SessionLabels>(() => new Map());
  const [showGuesses, setShowGuesses] = useState(true);
  const [wholeTrack, setWholeTrack] = useState(false);
  const [help, setHelp] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const gridRef = useRef<HTMLElement>(null);
  const tileRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // A new page replaces the tiles; a refetch of the same page only refreshes guesses.
  const shownKey = useRef("");
  useEffect(() => {
    const data = page.data;
    if (!data || page.isPlaceholderData) return;
    const same = shownKey.current === pageKey;
    shownKey.current = pageKey;
    setTiles((prev) =>
      same && prev.key === pageKey
        ? { key: pageKey, crops: mergePage(prev.crops, data.items) }
        : { key: pageKey, crops: data.items },
    );
    if (!same) setFocus(0);
  }, [page.data, page.isPlaceholderData, pageKey]);

  const crops = tiles.key === pageKey ? tiles.crops : [];
  const dogList = dogs.data?.dogs ?? [];
  const keyed = useMemo(() => keyedDogs(dogs.data?.dogs), [dogs.data]);
  const byId = useMemo(() => dogsById(dogs.data?.dogs), [dogs.data]);
  const cameraNames = useMemo(
    () => new Map((cameras.data ?? []).map((c) => [c.id, c.name])),
    [cameras.data],
  );
  const focused: Crop | undefined = crops[Math.min(focus, crops.length - 1)];
  const minGallery =
    settings.data?.analytics.identity.minGallery ?? defaultIdentitySettings().minGallery;

  const setFilter = (next: Partial<CropFilters>) => {
    setFilters((prev) => ({ ...prev, ...next }));
    setCursor(undefined);
  };

  const updateLabels = (changes: ReadonlyMap<number, CropLabel | null>) => {
    setTiles((prev) => {
      let next = prev.crops;
      for (const [id, label] of changes) next = setCropLabel(next, id, label);
      return { ...prev, crops: next };
    });
  };
  const record = (items: readonly { id: number; lighting: Lighting; label: CropLabel | null }[]) =>
    setSession((prev) => {
      let next = prev;
      for (const { id, lighting, label } of items) next = recordSession(next, id, lighting, label);
      return next;
    });
  const afterSave = () => {
    void client.invalidateQueries({ queryKey: queryKeys.identity.gallery() });
    void client.invalidateQueries({ queryKey: queryKeys.identity.tracks() });
  };
  const dropUndo = (entry: UndoEntry) => setUndoStack((prev) => prev.filter((e) => e !== entry));

  /** Write one crop's label (null clears it), optimistic with rollback. */
  const writeLabel = (crop: Crop, next: CropLabel | null) => {
    const previous = crop.label;
    const entry: UndoEntry = { previous: [{ embeddingId: crop.embeddingId, label: previous }] };
    updateLabels(new Map([[crop.embeddingId, next]]));
    record([{ id: crop.embeddingId, lighting: crop.lighting, label: next }]);
    setUndoStack((prev) => pushUndo(prev, entry));
    setToast(null);
    const request =
      next === null
        ? cropApi.deleteLabel(crop.embeddingId)
        : cropApi.putLabel(crop.embeddingId, labelRequest(next));
    request.then(
      (saved) => {
        updateLabels(new Map([[crop.embeddingId, saved.label]]));
        afterSave();
      },
      (error: unknown) => {
        updateLabels(new Map([[crop.embeddingId, previous]]));
        record([{ id: crop.embeddingId, lighting: crop.lighting, label: previous }]);
        dropUndo(entry);
        setToast(labelErrorMessage(error));
      },
    );
  };

  /** Label every (not held-out) crop of the focused crop's track. */
  const labelTrack = async (crop: Crop, choice: IdentityChoice) => {
    setToast(null);
    let targets: Crop[];
    try {
      targets = (await cropApi.trackCrops(crop.trackId)).items.filter((c) => !c.heldOut);
    } catch (error) {
      setToast(`Could not load the track's crops: ${errorMessage(error)}`);
      return;
    }
    if (targets.length === 0) {
      setToast(HELD_OUT_MESSAGE);
      return;
    }
    const visible = new Map(crops.map((c) => [c.embeddingId, c.label]));
    const before = targets.map((c) => ({
      embeddingId: c.embeddingId,
      label: visible.has(c.embeddingId) ? (visible.get(c.embeddingId) ?? null) : c.label,
      lighting: c.lighting,
    }));
    const after = new Map(before.map((b) => [b.embeddingId, withIdentity(b.label, choice)]));
    updateLabels(after);
    record(
      before.map((b) => ({
        id: b.embeddingId,
        lighting: b.lighting,
        label: after.get(b.embeddingId) ?? null,
      })),
    );
    const entry: UndoEntry = {
      previous: before.map(({ embeddingId, label }) => ({ embeddingId, label })),
    };
    setUndoStack((prev) => pushUndo(prev, entry));
    try {
      const result = await cropApi.labelBatch({
        items: targets.map((c) =>
          choice.identity === "dog"
            ? { embeddingId: c.embeddingId, identity: "dog", dogId: choice.dogId }
            : { embeddingId: c.embeddingId, identity: choice.identity },
        ),
      });
      if (result.refused.length > 0) {
        const refused = new Set(result.refused.map((r) => r.embeddingId));
        const restore = before.filter((b) => refused.has(b.embeddingId));
        updateLabels(new Map(restore.map((b) => [b.embeddingId, b.label])));
        record(restore.map((b) => ({ id: b.embeddingId, lighting: b.lighting, label: b.label })));
        setToast(
          `Labelled ${result.updated} of ${targets.length} crops of the track; ${refused.size} refused.`,
        );
      } else {
        setToast(`Labelled ${result.updated} crops of the track.`);
      }
      afterSave();
    } catch (error) {
      updateLabels(new Map(before.map((b) => [b.embeddingId, b.label])));
      record(before.map((b) => ({ id: b.embeddingId, lighting: b.lighting, label: b.label })));
      dropUndo(entry);
      setToast(labelErrorMessage(error));
    }
  };

  const undo = () => {
    const entry = undoStack.at(-1);
    if (!entry) {
      setToast("Nothing to undo.");
      return;
    }
    setUndoStack((prev) => prev.slice(0, -1));
    const current = new Map(crops.map((c) => [c.embeddingId, c]));
    const restore = new Map(entry.previous.map((p) => [p.embeddingId, p.label]));
    const redo = new Map(
      entry.previous.map((p) => [p.embeddingId, current.get(p.embeddingId)?.label ?? null]),
    );
    updateLabels(restore);
    record(
      entry.previous.flatMap((p) => {
        const crop = current.get(p.embeddingId);
        return crop ? [{ id: p.embeddingId, lighting: crop.lighting, label: p.label }] : [];
      }),
    );
    setToast("Undone.");
    cropApi.labelBatch(undoBatch(entry)).then(afterSave, (error: unknown) => {
      updateLabels(redo);
      setUndoStack((prev) => pushUndo(prev, entry));
      setToast(`Could not undo: ${errorMessage(error)}`);
    });
  };

  const nextPage = (force: boolean) => {
    if (!force && !allLabelled(crops)) {
      const left = crops.filter((c) => !c.heldOut && c.label?.identity == null).length;
      setToast(`Label every crop first (${left} left), or skip the page.`);
      return;
    }
    setToast(null);
    // An unlabelled page shrinks as crops are labelled: start again from the first page.
    if (!force && filters.status === "unlabelled") {
      setCursor(undefined);
      setSeq((s) => s + 1);
    } else if (page.data?.nextCursor) {
      setCursor(page.data.nextCursor);
    } else {
      setToast("This is the last page.");
    }
  };

  const run = (action: KeyAction) => {
    if (action.type === "help") return setHelp((h) => !h);
    if (action.type === "closeHelp") return setHelp(false);
    if (action.type === "move") {
      return setFocus((f) =>
        moveFocus(f, crops.length, measureColumns(gridRef.current), action.direction),
      );
    }
    if (action.type === "undo") return undo();
    if (action.type === "nextPage") return nextPage(false);
    if (!focused) return;
    if (focused.heldOut) return setToast(HELD_OUT_MESSAGE);
    if (action.type === "identity") {
      if (action.wholeTrack) void labelTrack(focused, action.choice);
      else writeLabel(focused, withIdentity(focused.label, action.choice));
    } else if (action.type === "posture") {
      writeLabel(focused, withPosture(focused.label, action.posture));
    } else if (action.type === "clear") {
      if (focused.label) writeLabel(focused, null);
    }
  };

  /** The buttons' identity action (the "whole track" toggle applies to the next one). */
  const runIdentity = (choice: IdentityChoice) => {
    run({ type: "identity", choice, wholeTrack });
    setWholeTrack(false);
  };

  // Keys go through a ref so the listener always sees the latest state.
  const onKey = useRef<(e: KeyboardEvent) => void>(() => undefined);
  onKey.current = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
    // A sheet owns the keyboard while it is open.
    if (filtersOpen || moreOpen) return;
    // Enter on a toolbar button presses that button.
    if (e.key === "Enter" && e.target instanceof HTMLButtonElement && !e.target.dataset["tile"]) {
      return;
    }
    const action = keyAction({ key: e.key, code: e.code, shiftKey: e.shiftKey }, keyed);
    if (!action) return;
    if (help && action.type !== "help" && action.type !== "closeHelp") return;
    e.preventDefault();
    run(action);
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // Keep the keyboard focus on the focused tile while the grid has it.
  useEffect(() => {
    const active = document.activeElement;
    const tile = tileRefs.current[focus];
    if (!tile) return;
    if (active === document.body || (active instanceof HTMLElement && active.dataset["tile"])) {
      tile.focus({ preventScroll: true });
      tile.scrollIntoView?.({ block: "nearest" });
    }
  }, [focus]);

  const counts = sessionCounts(session);
  const galleryCounts = new Map(
    (gallery.data?.perDog ?? []).map((row) => [row.dogId, { day: row.day, ir: row.ir }]),
  );
  const counterRows: { cls: number | "not_ours"; name: string; color?: string }[] = [
    ...keyed.map((d) => ({ cls: d.id, name: d.name, color: d.color })),
    { cls: "not_ours", name: "Not our dog" },
  ];

  const filterCount = activeFilterCount(filters);
  const posture: PostureValue = focused?.label?.posture ?? "none";
  const canLabel = focused !== undefined && !focused.heldOut;
  const setPosture = (value: PostureValue) => {
    if (value !== "none") run({ type: "posture", posture: value });
    else if (focused?.label?.posture) run({ type: "posture", posture: focused.label.posture });
  };
  const firstPage = () => {
    setCursor(undefined);
    setSeq((s) => s + 1);
  };
  const secondary = (inSheet: boolean) => (
    <>
      <SegmentedControl
        label="Posture"
        options={POSTURE_OPTIONS.map((o) => ({ ...o, disabled: !canLabel }))}
        value={posture}
        onChange={setPosture}
        block={inSheet}
      />
      <div className={styles["secondaryButtons"]}>
        <Button onClick={() => run({ type: "clear" })} disabled={!focused?.label} block={inSheet}>
          Clear label
        </Button>
        <Button onClick={() => nextPage(true)} disabled={!page.data?.nextCursor} block={inSheet}>
          Skip page
        </Button>
        <Button onClick={firstPage} block={inSheet}>
          First page
        </Button>
        {!inSheet && (
          <Button variant="ghost" onClick={() => setHelp(true)}>
            ? Keys
          </Button>
        )}
      </div>
    </>
  );

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Label crops</h1>
        <span className={cx(styles["muted"], styles["desktopOnly"])}>Press ? for the keys.</span>
        <div className={styles["headerTools"]}>
          <label className={styles["check"]}>
            <input
              type="checkbox"
              checked={showGuesses}
              onChange={(e) => setShowGuesses(e.target.checked)}
            />{" "}
            Show guesses
          </label>
          <Button icon="filter" onClick={() => setFiltersOpen(true)}>
            Filters{filterCount > 0 ? ` (${filterCount})` : ""}
          </Button>
        </div>
      </header>

      <Sheet
        open={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        title="Filters"
        footer={
          <div className={styles["sheetFooter"]}>
            <Button
              onClick={() => {
                setFilters(DEFAULT_FILTERS);
                setCursor(undefined);
              }}
              disabled={filterCount === 0}
            >
              Reset
            </Button>
            <Button variant="primary" onClick={() => setFiltersOpen(false)}>
              Done
            </Button>
          </div>
        }
      >
        <div className={styles["filters"]}>
          <label>
            Camera
            <select
              value={filters.cameraId ?? ""}
              onChange={(e) => setFilter({ cameraId: e.target.value || undefined })}
            >
              <option value="">All cameras</option>
              {(cameras.data ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Lighting
            <select
              value={filters.lighting ?? ""}
              onChange={(e) => {
                const v = e.target.value;
                setFilter({ lighting: v === "day" || v === "ir" ? v : undefined });
              }}
            >
              <option value="">Day and IR</option>
              <option value="day">Day</option>
              <option value="ir">IR (night)</option>
            </select>
          </label>
          <label>
            From
            <input
              type="date"
              value={filters.fromDay ?? ""}
              onChange={(e) => setFilter({ fromDay: e.target.value || undefined })}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={filters.toDay ?? ""}
              onChange={(e) => setFilter({ toDay: e.target.value || undefined })}
            />
          </label>
          <label>
            Show
            <select
              value={filters.status}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "unlabelled" || v === "labelled" || v === "all") setFilter({ status: v });
              }}
            >
              <option value="unlabelled">Unlabelled</option>
              <option value="labelled">Labelled</option>
              <option value="all">All (incl. held out)</option>
            </select>
          </label>
          <label>
            Order
            <select
              value={filters.order}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "spread" || v === "uncertain" || v === "time") setFilter({ order: v });
              }}
            >
              <option value="spread">Spread over tracks</option>
              <option value="uncertain">Most uncertain first</option>
              <option value="time">Newest first</option>
            </select>
          </label>
        </div>
      </Sheet>

      {dogs.isSuccess && keyed.length === 0 && (
        <p className={styles["muted"]}>
          Add your dogs on the <a href="/dogs">Dogs page</a> first: keys 1-9 pick a dog in its order
          there.
        </p>
      )}

      <ul className={styles["counters"]} aria-label="Labelled this session">
        {counterRows.map((row) => {
          const session = counts.get(row.cls) ?? { day: 0, ir: 0 };
          const total = galleryCounts.get(row.cls) ?? { day: 0, ir: 0 };
          return (
            <li key={String(row.cls)} style={dogStyle(row.color)}>
              <strong>{row.name}</strong>
              <span className="num">
                This session: {session.day} day, {session.ir} IR
              </span>
              {row.cls !== "not_ours" && (
                <>
                  <span className="num">
                    Gallery day {total.day}/{minGallery}
                  </span>
                  <progress
                    value={galleryProgress(total.day, minGallery)}
                    max={1}
                    aria-label={`${row.name} day gallery`}
                  />
                  <span className="num">
                    Gallery IR {total.ir}/{minGallery}
                  </span>
                  <progress
                    value={galleryProgress(total.ir, minGallery)}
                    max={1}
                    aria-label={`${row.name} IR gallery`}
                  />
                </>
              )}
            </li>
          );
        })}
      </ul>

      {page.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the crops: {errorMessage(page.error)}
        </p>
      )}
      {page.isSuccess && crops.length === 0 && !page.isPlaceholderData && (
        <p className={styles["muted"]}>
          No crops to label here. Crops appear as the cameras track dogs; try other filters.
        </p>
      )}

      <section className={styles["grid"]} ref={gridRef} aria-label="Crops">
        {crops.map((crop, i) => (
          <CropTile
            key={crop.embeddingId}
            crop={crop}
            focused={i === focus}
            cameraName={cameraNames.get(crop.cameraId) ?? crop.cameraId}
            dogs={byId}
            showGuess={showGuesses}
            onFocus={() => setFocus(i)}
            buttonRef={(el) => {
              tileRefs.current[i] = el;
            }}
          />
        ))}
      </section>

      {dogList.length > 0 && keyed.length < dogList.filter((d) => !d.archived).length && (
        <p className={styles["muted"]}>Only the first nine dogs have a number key.</p>
      )}

      <div className={styles["actionBar"]}>
        <p className={styles["toast"]} role="status" aria-live="polite">
          {toast}
        </p>
        <div className={styles["identityRow"]}>
          {keyed.map((dog, i) => (
            <Button
              key={dog.id}
              size="lg"
              className={styles["dogButton"]}
              style={dogStyle(dog.color)}
              onClick={() => runIdentity({ identity: "dog", dogId: dog.id })}
            >
              <kbd className={styles["key"]}>{i + 1}</kbd> {dog.name}
            </Button>
          ))}
          <Button size="lg" onClick={() => runIdentity({ identity: "not_ours", dogId: null })}>
            <kbd className={styles["key"]}>0</kbd> Not our dog
          </Button>
          <Button size="lg" onClick={() => runIdentity({ identity: "unsure", dogId: null })}>
            <kbd className={styles["key"]}>u</kbd> Unsure
          </Button>
          <Button size="lg" onClick={() => runIdentity({ identity: "bad_crop", dogId: null })}>
            <kbd className={styles["key"]}>b</kbd> Bad crop
          </Button>
        </div>
        <div className={styles["controlRow"]}>
          <Button
            variant="ghost"
            aria-pressed={wholeTrack}
            onClick={() => setWholeTrack((w) => !w)}
            title="The next dog / not-our-dog button labels every crop of the track (Shift+key)"
          >
            Whole track
          </Button>
          <Button
            variant="ghost"
            icon="undo"
            onClick={() => run({ type: "undo" })}
            disabled={!undoStack.length}
          >
            <kbd className={styles["key"]}>z</kbd> Undo
          </Button>
          <Button variant="primary" onClick={() => nextPage(false)}>
            Next page
          </Button>
          <IconButton
            icon="more"
            label="More actions"
            className={styles["phoneOnly"]}
            onClick={() => setMoreOpen(true)}
          />
          <div className={cx(styles["secondary"], styles["desktopOnly"])}>{secondary(false)}</div>
        </div>
      </div>

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title="More actions">
        <div className={styles["sheetBody"]}>{secondary(true)}</div>
      </Sheet>

      {help && <HelpOverlay dogs={keyed} onClose={() => setHelp(false)} />}
    </div>
  );
}

function PredictionChip({
  prediction,
  dogs,
}: {
  prediction: CropPrediction;
  dogs: ReadonlyMap<number, Dog>;
}) {
  const dog = prediction.dogId === null ? undefined : dogs.get(prediction.dogId);
  const text =
    prediction.vote === "dog"
      ? (dog?.name ?? "A dog")
      : prediction.vote === "not_ours"
        ? "Not ours"
        : "Unknown";
  return (
    <span
      className={`${styles["chip"]} ${styles["guess"]}`}
      style={dogStyle(dog?.color)}
      title={`Guess: similarity ${prediction.s1.toFixed(2)}, next ${prediction.s2.toFixed(2)}`}
    >
      Guess: {text} {prediction.s1.toFixed(2)}
    </span>
  );
}

export function labelText(label: CropLabel, dogs: ReadonlyMap<number, Dog>): string {
  const identity =
    label.identity === "dog"
      ? (dogs.get(label.dogId ?? -1)?.name ?? "A dog")
      : label.identity === null
        ? null
        : IDENTITY_TEXT[label.identity];
  return [identity, label.posture].filter(Boolean).join(" · ");
}

function CropTile({
  crop,
  focused,
  cameraName,
  dogs,
  showGuess,
  onFocus,
  buttonRef,
}: {
  crop: Crop;
  focused: boolean;
  cameraName: string;
  dogs: ReadonlyMap<number, Dog>;
  showGuess: boolean;
  onFocus(): void;
  buttonRef(el: HTMLButtonElement | null): void;
}) {
  const labelDog = crop.label?.dogId == null ? undefined : dogs.get(crop.label.dogId);
  const classes = [
    styles["tile"],
    focused ? styles["focused"] : "",
    crop.heldOut ? styles["heldOut"] : "",
  ];
  return (
    <button
      type="button"
      ref={buttonRef}
      data-tile="1"
      aria-current={focused}
      aria-label={`Crop ${crop.embeddingId}, ${cameraName}, ${formatWhen(crop.tsMs)}${
        crop.heldOut ? ", held out" : ""
      }`}
      tabIndex={focused ? 0 : -1}
      className={classes.filter(Boolean).join(" ")}
      onClick={onFocus}
    >
      {crop.hasImage ? (
        <img
          className={styles["image"]}
          src={cropImageUrl(crop.embeddingId)}
          alt=""
          loading="lazy"
          width={224}
          height={224}
        />
      ) : (
        <span className={styles["noImage"]}>No image</span>
      )}
      <span className={styles["meta"]}>
        <span>{cameraName}</span>
        <span>{formatWhen(crop.tsMs)}</span>
        <span className={styles["badge"]}>{crop.lighting === "ir" ? "IR" : "Day"}</span>
        {crop.heldOut && <span className={styles["badge"]}>Held out</span>}
      </span>
      <span className={styles["meta"]}>
        {showGuess && crop.prediction && !crop.heldOut && (
          <PredictionChip prediction={crop.prediction} dogs={dogs} />
        )}
        {crop.label && (
          <span className={styles["chip"]} style={dogStyle(labelDog?.color)}>
            {labelText(crop.label, dogs)}
          </span>
        )}
      </span>
    </button>
  );
}

function HelpOverlay({ dogs, onClose }: { dogs: readonly Dog[]; onClose(): void }) {
  return (
    <div className={styles["help"]} role="dialog" aria-modal="false" aria-label="Keys">
      <h2>Keys</h2>
      <dl>
        <dt>arrows, h j k l</dt>
        <dd>Move between crops</dd>
        {dogs.map((dog, i) => (
          <div key={dog.id} style={{ display: "contents" }}>
            <dt>{i + 1}</dt>
            <dd>{dog.name}</dd>
          </div>
        ))}
        <dt>0</dt>
        <dd>Not our dog</dd>
        <dt>Shift + digit</dt>
        <dd>Label every crop of the track</dd>
        <dt>u / b</dt>
        <dd>Unsure / bad crop</dd>
        <dt>y s t o</dt>
        <dd>Posture: lying, sitting, standing, other (again to clear)</dd>
        <dt>Backspace</dt>
        <dd>Clear the label</dd>
        <dt>z</dt>
        <dd>Undo the last change</dd>
        <dt>Enter</dt>
        <dd>Next page (once every crop is labelled)</dd>
        <dt>? / Esc</dt>
        <dd>Show / hide this help</dd>
      </dl>
      <p>Held-out crops are labelled on the review page.</p>
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  );
}
