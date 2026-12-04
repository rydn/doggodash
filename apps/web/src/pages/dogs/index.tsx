// Dogs page (/dogs): the user's dogs (name, colour, keyboard order, archive), their gallery
// counts and warnings, the gallery state and the threshold tuning sweep. Dog names come only
// from GET /api/dogs.
import {
  apiRoutes,
  DOG_COLOR_PRESETS,
  DOG_NAME_MAX_LENGTH,
  type Dog,
  type DogPatch,
  defaultIdentitySettings,
  type Gallery,
  type TuningRow,
} from "@doggodash/shared/api";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, type FormEvent, useId, useState } from "react";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import { dogsQuery, galleryQuery } from "../../api/dogs.js";
import { queryKeys } from "../../api/keys.js";
import { settingsQuery } from "../settings/index.js";
import styles from "./Dogs.module.css";
import {
  activeDogs,
  dogWarnings,
  GALLERY_WARNING_TEXT,
  nextPresetColor,
  reorderPatches,
} from "./dogs-math.js";

export const tuningQuery = () =>
  queryOptions({
    queryKey: queryKeys.identity.tuningOf({}),
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.tuning, { signal }),
  });

const dogApi = {
  create: (name: string, color: string) =>
    apiRequest(apiRoutes.identity.createDog, { body: { name, color } }),
  patch: (dogId: number, body: DogPatch) =>
    apiRequest(apiRoutes.identity.patchDog, { params: { dogId }, body }),
};

function dogErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "duplicate_name") {
    return "A dog with that name already exists.";
  }
  return errorMessage(error);
}

function swatch(color: string): CSSProperties {
  return { background: color };
}

function formatScore(value: number | null): string {
  return value === null ? "-" : value.toFixed(2);
}

function formatPercent(value: number | null): string {
  return value === null ? "-" : `${Math.round(value * 1000) / 10} %`;
}

export function DogsPage() {
  const client = useQueryClient();
  const dogs = useQuery(dogsQuery());
  const gallery = useQuery(galleryQuery());
  const settings = useQuery(settingsQuery());
  const [notice, setNotice] = useState<string | null>(null);

  const dogList = dogs.data?.dogs ?? [];
  const active = activeDogs(dogList);
  const archived = dogList.filter((dog) => dog.archived);
  const minGallery =
    settings.data?.analytics.identity.minGallery ?? defaultIdentitySettings().minGallery;

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.identity.dogs() }),
      client.invalidateQueries({ queryKey: queryKeys.identity.gallery() }),
    ]);

  const patch = useMutation({
    mutationFn: async (patches: { dogId: number; body: DogPatch }[]) => {
      for (const p of patches) await dogApi.patch(p.dogId, p.body);
    },
    onSuccess: () => setNotice(null),
    onError: (error) => setNotice(dogErrorMessage(error)),
    onSettled: refresh,
  });

  const move = (dog: Dog, direction: -1 | 1) =>
    patch.mutate(
      reorderPatches(dogList, dog.id, direction).map((p) => ({
        dogId: p.dogId,
        body: { sortOrder: p.sortOrder },
      })),
    );

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Dogs</h1>
        <a href="/identity/label">Label crops</a>
        <a href="/identity/review">Review &amp; evaluate</a>
      </header>

      {dogs.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the dogs: {errorMessage(dogs.error)}
        </p>
      )}
      {notice && (
        <p role="alert" className={styles["error"]}>
          {notice}
        </p>
      )}

      {dogs.isSuccess && active.length === 0 && (
        <section className={styles["panel"]} aria-label="Getting started">
          <h2>Teach DoggoDash your dogs</h2>
          <ol>
            <li>Add your dogs below (name and colour).</li>
            <li>
              Label crops on the <a href="/identity/label">labelling page</a>: a few day and a few
              night crops per dog, plus some of other dogs as "not our dog".
            </li>
            <li>
              Review a held-out week on the <a href="/identity/review">review page</a> to measure
              how well it tells them apart.
            </li>
          </ol>
        </section>
      )}

      {active.length > 0 && (
        <section className={styles["panel"]} aria-label="Your dogs">
          <h2>Your dogs</h2>
          <table className={styles["table"]}>
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Dog</th>
                <th scope="col">Day crops</th>
                <th scope="col">IR crops</th>
                <th scope="col">Cohesion</th>
                <th scope="col">Notes</th>
                <th scope="col">
                  <span className={styles["sr"]}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {active.map((dog, i) => (
                <DogRow
                  key={dog.id}
                  dog={dog}
                  index={i}
                  last={i === active.length - 1}
                  gallery={gallery.data}
                  minGallery={minGallery}
                  busy={patch.isPending}
                  onMove={(direction) => move(dog, direction)}
                  onPatch={(body) => patch.mutate([{ dogId: dog.id, body }])}
                />
              ))}
            </tbody>
          </table>
        </section>
      )}

      <AddDogForm dogs={dogList} onAdded={refresh} />

      {archived.length > 0 && (
        <section className={styles["panel"]} aria-label="Archived dogs">
          <h2>Archived</h2>
          <p className={styles["muted"]}>
            Archived dogs leave the gallery and the labelling keys; their history stays.
          </p>
          <ul className={styles["list"]}>
            {archived.map((dog) => (
              <li key={dog.id}>
                <span className={styles["swatch"]} style={swatch(dog.color)} aria-hidden />
                {dog.name}{" "}
                <button
                  type="button"
                  disabled={patch.isPending}
                  onClick={() => patch.mutate([{ dogId: dog.id, body: { archived: false } }])}
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <GalleryPanel gallery={gallery.data} error={gallery.error} />
      <TuningPanel />
    </div>
  );
}

function DogRow({
  dog,
  index,
  last,
  gallery,
  minGallery,
  busy,
  onMove,
  onPatch,
}: {
  dog: Dog;
  index: number;
  last: boolean;
  gallery: Gallery | undefined;
  minGallery: number;
  busy: boolean;
  onMove(direction: -1 | 1): void;
  onPatch(body: DogPatch): void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(dog.name);
  const [color, setColor] = useState(dog.color);
  const row = gallery?.perDog.find((r) => r.dogId === dog.id);
  const warnings = gallery ? dogWarnings(gallery, dog.id, minGallery) : [];

  const save = (e: FormEvent) => {
    e.preventDefault();
    const body: DogPatch = {};
    if (name.trim() !== dog.name) body.name = name.trim();
    if (color !== dog.color) body.color = color;
    if (Object.keys(body).length > 0) onPatch(body);
    setEditing(false);
  };

  return (
    <tr>
      <td>{index < 9 ? index + 1 : ""}</td>
      <td>
        {editing ? (
          <form className={styles["inline"]} onSubmit={save}>
            <input
              aria-label="Name"
              value={name}
              maxLength={DOG_NAME_MAX_LENGTH}
              required
              onChange={(e) => setName(e.target.value)}
            />
            <ColorPicker value={color} onChange={setColor} />
            <button type="submit">Save</button>
            <button
              type="button"
              onClick={() => {
                setName(dog.name);
                setColor(dog.color);
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <span className={styles["dog"]}>
            <span className={styles["swatch"]} style={swatch(dog.color)} aria-hidden />
            {dog.name}
          </span>
        )}
      </td>
      <td>{row?.day ?? 0}</td>
      <td>{row?.ir ?? 0}</td>
      <td>{formatScore(row?.cohesion ?? null)}</td>
      <td>
        {warnings.map((w) => (
          <div key={w} className={styles["warn"]}>
            {w}
          </div>
        ))}
      </td>
      <td className={styles["rowActions"]}>
        <button
          type="button"
          aria-label={`Move ${dog.name} up`}
          disabled={busy || index === 0}
          onClick={() => onMove(-1)}
        >
          ↑
        </button>
        <button
          type="button"
          aria-label={`Move ${dog.name} down`}
          disabled={busy || last}
          onClick={() => onMove(1)}
        >
          ↓
        </button>
        <button type="button" onClick={() => setEditing(true)} disabled={editing}>
          Edit
        </button>
        <button type="button" disabled={busy} onClick={() => onPatch({ archived: true })}>
          Archive
        </button>
      </td>
    </tr>
  );
}

function ColorPicker({ value, onChange }: { value: string; onChange(color: string): void }) {
  const name = useId();
  return (
    <fieldset className={styles["colors"]}>
      <legend className={styles["sr"]}>Colour</legend>
      {DOG_COLOR_PRESETS.map((c) => (
        <label key={c} className={styles["preset"]} style={swatch(c)}>
          <input
            type="radio"
            name={name}
            className={styles["sr"]}
            aria-label={c}
            checked={value === c}
            onChange={() => onChange(c)}
          />
        </label>
      ))}
      <input
        type="color"
        aria-label="Custom colour"
        value={value}
        onChange={(e) => onChange(e.target.value.toLowerCase())}
      />
    </fieldset>
  );
}

function AddDogForm({ dogs, onAdded }: { dogs: readonly Dog[]; onAdded(): Promise<unknown> }) {
  const [name, setName] = useState("");
  const [color, setColor] = useState<string | null>(null);
  const shown = color ?? nextPresetColor(dogs);
  const create = useMutation({
    mutationFn: () => dogApi.create(name.trim(), shown),
    onSuccess: async () => {
      setName("");
      setColor(null);
      await onAdded();
    },
  });

  return (
    <section className={styles["panel"]} aria-label="Add a dog">
      <h2>Add a dog</h2>
      <form
        className={styles["inline"]}
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <label>
          Name{" "}
          <input
            value={name}
            maxLength={DOG_NAME_MAX_LENGTH}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <ColorPicker value={shown} onChange={setColor} />
        <button type="submit" disabled={create.isPending || !name.trim()}>
          Add dog
        </button>
      </form>
      {create.isError && (
        <p role="alert" className={styles["error"]}>
          {dogErrorMessage(create.error)}
        </p>
      )}
    </section>
  );
}

function GalleryPanel({ gallery, error }: { gallery: Gallery | undefined; error: Error | null }) {
  if (error) {
    return (
      <p role="alert" className={styles["error"]}>
        Could not load the gallery: {errorMessage(error)}
      </p>
    );
  }
  if (!gallery) return null;
  const notOurs = gallery.perDog.find((r) => r.dogId === "not_ours");
  return (
    <section className={styles["panel"]} aria-label="Gallery">
      <h2>Gallery</h2>
      <dl className={styles["facts"]}>
        <dt>Revision</dt>
        <dd>{gallery.rev}</dd>
        <dt>Model</dt>
        <dd>{gallery.model ?? "No model yet"}</dd>
        <dt>Day</dt>
        <dd>{gallery.decisive.day ? "Decisive" : "Not decisive (day tracks stay unknown)"}</dd>
        <dt>Night (IR)</dt>
        <dd>{gallery.decisive.ir ? "Decisive" : "Not decisive (night tracks stay unknown)"}</dd>
        <dt>Not our dog</dt>
        <dd>
          {notOurs?.day ?? 0} day, {notOurs?.ir ?? 0} IR crops
        </dd>
      </dl>
      {gallery.warnings.length > 0 && (
        <ul className={styles["warnings"]}>
          {gallery.warnings.map((w) => (
            <li key={w} className={styles["warn"]}>
              {GALLERY_WARNING_TEXT[w]}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TuningPanel() {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const tuning = useQuery({ ...tuningQuery(), enabled: open });
  const settings = useQuery(settingsQuery());
  const current = settings.data?.analytics.identity;
  const apply = useMutation({
    mutationFn: (row: TuningRow) =>
      apiRequest(apiRoutes.system.patchSettings, {
        body: { analytics: { identity: { minScore: row.minScore, minMargin: row.minMargin } } },
      }),
    onSuccess: (saved) => {
      client.setQueryData(settingsQuery().queryKey, saved);
      void client.invalidateQueries({ queryKey: queryKeys.identity.all() });
    },
  });

  return (
    <section className={styles["panel"]} aria-label="Threshold tuning">
      <h2>Threshold tuning</h2>
      <p className={styles["muted"]}>
        A leave-one-out sweep over the tracks you corrected outside held-out spans (held-out weeks
        are never used for tuning).
        {current &&
          ` Current: min score ${current.minScore.toFixed(2)}, min margin ${current.minMargin.toFixed(2)}.`}
      </p>
      {!open && (
        <button type="button" onClick={() => setOpen(true)}>
          Run the sweep
        </button>
      )}
      {tuning.isError && (
        <p role="alert" className={styles["error"]}>
          Could not run the sweep: {errorMessage(tuning.error)}
        </p>
      )}
      {apply.isError && (
        <p role="alert" className={styles["error"]}>
          Could not save the thresholds: {errorMessage(apply.error)}
        </p>
      )}
      {tuning.data && tuning.data.n === 0 && (
        <p className={styles["muted"]}>
          No corrected tracks yet: correct some tracks first (event drawer or review page).
        </p>
      )}
      {tuning.data && tuning.data.n > 0 && (
        <table className={styles["table"]}>
          <caption>{tuning.data.n} corrected tracks</caption>
          <thead>
            <tr>
              <th scope="col">Min score</th>
              <th scope="col">Min margin</th>
              <th scope="col">Accuracy</th>
              <th scope="col">Coverage</th>
              <th scope="col">
                <span className={styles["sr"]}>Use</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {tuning.data.rows.map((row) => {
              const best =
                tuning.data.best?.minScore === row.minScore &&
                tuning.data.best.minMargin === row.minMargin;
              return (
                <tr key={`${row.minScore}-${row.minMargin}`} className={best ? styles["best"] : ""}>
                  <td>{row.minScore.toFixed(2)}</td>
                  <td>{row.minMargin.toFixed(2)}</td>
                  <td>{formatPercent(row.accuracy)}</td>
                  <td>{formatPercent(row.coverage)}</td>
                  <td>
                    {best && (
                      <button
                        type="button"
                        disabled={apply.isPending}
                        onClick={() => apply.mutate(row)}
                      >
                        Use these thresholds
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {apply.isSuccess && <p className={styles["ok"]}>Thresholds saved.</p>}
    </section>
  );
}
