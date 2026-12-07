// Dogs hub (/dogs): a "Tag N dogs" call to action (the /dogs/tag queue, counted like the tab
// badge), the user's dogs as cards (name, colour, keyboard order, crop counts, warnings; edit and
// archive in a sheet), the gallery state and the threshold tuning sweep. Dog names come only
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
import { Link } from "@tanstack/react-router";
import { type CSSProperties, type FormEvent, useId, useState } from "react";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import { dogsQuery, galleryQuery } from "../../api/dogs.js";
import { queryKeys } from "../../api/keys.js";
import { queueBadge } from "../../components/nav/nav-items.js";
import { dogQueueCountQuery } from "../../components/nav/queue-counts.js";
import { Button, Card, IconButton, Sheet } from "../../components/ui/index.js";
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
        <nav className={styles["links"]} aria-label="Dog tools">
          <Link to="/identity/label">Label crops</Link>
          <Link to="/identity/review">Review &amp; evaluate</Link>
        </nav>
      </header>

      <TagCallToAction />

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
              Label crops on the <Link to="/identity/label">labelling page</Link>: a few day and a
              few night crops per dog, plus some of other dogs as "not our dog".
            </li>
            <li>
              Review a held-out week on the <Link to="/identity/review">review page</Link> to
              measure how well it tells them apart.
            </li>
          </ol>
        </section>
      )}

      {active.length > 0 && (
        <section aria-labelledby="dogs-yours">
          <h2 id="dogs-yours" className={styles["sectionTitle"]}>
            Your dogs
          </h2>
          <ul className={styles["dogGrid"]} aria-label="Your dogs">
            {active.map((dog, i) => (
              <DogCard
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
          </ul>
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
                <Button
                  disabled={patch.isPending}
                  onClick={() => patch.mutate([{ dogId: dog.id, body: { archived: false } }])}
                >
                  Restore
                </Button>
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

/** "Tag N dogs" -> /dogs/tag, counted from the same first queue page as the Dogs tab badge. */
function TagCallToAction() {
  const count = useQuery(dogQueueCountQuery());
  const badge = count.data ? queueBadge(count.data.count, count.data.hasMore) : null;
  return (
    <Card className={styles["cta"]} aria-label="Tag dogs">
      <div>
        <h2>{badge ? `${badge} dog tracks to tag` : "Tag dogs"}</h2>
        <p className={styles["muted"]}>
          {badge
            ? "One tap per track tells DoggoDash which dog it was."
            : count.isSuccess
              ? "All caught up: every closed dog track has an identity."
              : "Tag whole tracks with one tap."}
        </p>
      </div>
      <Link className={styles["ctaLink"]} to="/dogs/tag">
        {badge ? `Tag ${badge} dogs` : "Open the queue"}
      </Link>
    </Card>
  );
}

function DogCard({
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
  const row = gallery?.perDog.find((r) => r.dogId === dog.id);
  const warnings = gallery ? dogWarnings(gallery, dog.id, minGallery) : [];

  return (
    <Card as="li" className={styles["dogCard"]} aria-label={dog.name}>
      <div className={styles["dogHead"]}>
        <span className={styles["dog"]}>
          <span className={styles["swatch"]} style={swatch(dog.color)} aria-hidden />
          {dog.name}
        </span>
        {index < 9 && (
          <span className={styles["key"]} title="Labelling key">
            Key <span className="num">{index + 1}</span>
          </span>
        )}
      </div>
      <dl className={styles["counts"]}>
        <div>
          <dt>Day crops</dt>
          <dd className="num">{row?.day ?? 0}</dd>
        </div>
        <div>
          <dt>IR crops</dt>
          <dd className="num">{row?.ir ?? 0}</dd>
        </div>
        <div>
          <dt>Cohesion</dt>
          <dd className="num">{formatScore(row?.cohesion ?? null)}</dd>
        </div>
      </dl>
      {warnings.map((w) => (
        <p key={w} className={styles["warn"]}>
          {w}
        </p>
      ))}
      <div className={styles["cardActions"]}>
        <IconButton
          icon="chevron-left"
          label={`Move ${dog.name} up`}
          disabled={busy || index === 0}
          onClick={() => onMove(-1)}
        />
        <IconButton
          icon="chevron-right"
          label={`Move ${dog.name} down`}
          disabled={busy || last}
          onClick={() => onMove(1)}
        />
        <Button icon="settings" onClick={() => setEditing(true)}>
          Edit
        </Button>
      </div>
      <EditDogSheet
        dog={dog}
        open={editing}
        busy={busy}
        onClose={() => setEditing(false)}
        onPatch={(body) => {
          onPatch(body);
          setEditing(false);
        }}
      />
    </Card>
  );
}

function EditDogSheet({
  dog,
  open,
  busy,
  onClose,
  onPatch,
}: {
  dog: Dog;
  open: boolean;
  busy: boolean;
  onClose(): void;
  onPatch(body: DogPatch): void;
}) {
  const [name, setName] = useState(dog.name);
  const [color, setColor] = useState(dog.color);
  const formId = useId();

  const close = () => {
    setName(dog.name);
    setColor(dog.color);
    onClose();
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    const body: DogPatch = {};
    if (name.trim() !== dog.name) body.name = name.trim();
    if (color !== dog.color) body.color = color;
    if (Object.keys(body).length > 0) onPatch(body);
    else onClose();
  };

  return (
    <Sheet
      open={open}
      onClose={close}
      title={`Edit ${dog.name}`}
      footer={
        <div className={styles["sheetFooter"]}>
          <Button variant="danger" disabled={busy} onClick={() => onPatch({ archived: true })}>
            Archive
          </Button>
          <Button variant="primary" type="submit" form={formId}>
            Save
          </Button>
        </div>
      }
    >
      <form id={formId} className={styles["editForm"]} onSubmit={save}>
        <label>
          Name
          <input
            value={name}
            maxLength={DOG_NAME_MAX_LENGTH}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <ColorPicker value={color} onChange={setColor} />
      </form>
    </Sheet>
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
