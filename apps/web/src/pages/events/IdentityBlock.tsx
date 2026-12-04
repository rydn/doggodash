// Identity of one event in the drawer: the effective identity chip, the automatic result with its
// confidence and votes, a correction select, the embedding crop strip with per-crop votes and
// quick labels, and the track's activity (segments, top speed, playing). When opened from the
// blind review (`blind`) the automatic result and the per-crop votes stay hidden.
import type {
  ActivitySegment,
  Dog,
  EffectiveIdentityStatus,
  TrackCorrectionRequest,
  TrackDetail,
  TrackIdentity,
} from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { errorMessage } from "../../api/client.js";
import {
  cropImageUrl,
  dogsQuery,
  trackIdentityQuery,
  trackInteractionsQuery,
  trackSegmentsQuery,
  useCorrectionMutation,
  useCropLabelMutation,
} from "../identity-review/queries.js";
import { formatPct, identityLook, keyDogs } from "../identity-review/review-math.js";
import { formatDuration } from "../storage/format.js";
import { formatClock } from "../timeline/timeline-math.js";
import styles from "./Events.module.css";

/** The chip of an effective identity (dog colour and name, or the status). */
export function IdentityChip({
  status,
  dogId,
  corrected = false,
  dogs,
}: {
  status: EffectiveIdentityStatus;
  dogId: number | null;
  corrected?: boolean;
  dogs: readonly Dog[];
}) {
  const look = identityLook(status, dogId, dogs);
  return (
    <span className={styles["chip"]} data-identity={status}>
      <i className={styles["dot"]} style={{ background: look.color }} />
      {look.text}
      {corrected && <span className={styles["muted"]}> (corrected)</span>}
    </span>
  );
}

const REASON_TEXT = {
  gallery_incomplete: "a dog has no crops in this lighting yet",
  too_few_votes: "too few confident crops",
  split: "the crops disagree",
} as const;

/** "dog:3" / "not_ours" / "none" value of the correction select. */
function selectValue(identity: TrackIdentity): string {
  const c = identity.correction;
  if (!c) return "auto";
  return c.kind === "dog" ? `dog:${c.dogId}` : c.kind;
}

function parseCorrection(value: string): TrackCorrectionRequest | null {
  if (value === "auto") return null;
  if (value.startsWith("dog:")) return { kind: "dog", dogId: Number(value.slice(4)) };
  if (value === "not_ours" || value === "mixed" || value === "not_a_dog") return { kind: value };
  return null;
}

export function IdentityBlock({ track, blind = false }: { track: TrackDetail; blind?: boolean }) {
  const identity = useQuery(trackIdentityQuery(track.id));
  const dogsResult = useQuery(dogsQuery());
  const dogs = dogsResult.data?.dogs ?? [];
  const correct = useCorrectionMutation();
  const label = useCropLabelMutation();
  const id = identity.data;

  // Dog and cat form one identity group: small dogs are often detected as cats.
  if (track.class !== "dog" && track.class !== "cat") return null;
  return (
    <section className={styles["identity"]} aria-label="Identity">
      <h3>Identity</h3>
      {identity.isPending && <p className={styles["muted"]}>Loading identity…</p>}
      {identity.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the identity: {errorMessage(identity.error)}
        </p>
      )}
      {id && (
        <>
          <p>
            {blind && !id.correction ? (
              // No correction: the effective identity is the model's guess, which blind mode hides.
              <span className={styles["chip"]} data-identity="hidden">
                hidden (blind review)
              </span>
            ) : (
              <IdentityChip
                status={id.effective?.status ?? "unknown"}
                dogId={id.effective?.dogId ?? null}
                corrected={Boolean(id.correction)}
                dogs={dogs}
              />
            )}
          </p>
          {!blind && id.auto && <AutoResult identity={id} dogs={dogs} />}
          {blind && (
            <p className={styles["muted"]}>
              Opened from the blind review: the automatic result is hidden.
            </p>
          )}
          <label className={styles["correction"]}>
            Correct to
            <select
              value={selectValue(id)}
              disabled={correct.isPending}
              onChange={(e) =>
                correct.mutate({ trackId: id.trackId, correction: parseCorrection(e.target.value) })
              }
            >
              <option value="auto">Automatic (no correction)</option>
              {keyDogs(dogs).map((d) => (
                <option key={d.id} value={`dog:${d.id}`}>
                  {d.name}
                </option>
              ))}
              <option value="not_ours">Not our dog</option>
              <option value="mixed">Mixed (two dogs or an ID switch)</option>
              <option value="not_a_dog">Not a dog</option>
            </select>
          </label>
          {correct.isError && (
            <p role="alert" className={styles["error"]}>
              Could not save the correction: {errorMessage(correct.error)}
            </p>
          )}
          <CropStrip
            identity={id}
            dogs={dogs}
            blind={blind}
            onLabel={(embeddingId, request) => label.mutate({ embeddingId, label: request })}
            busy={label.isPending}
          />
          {label.isError && (
            <p role="alert" className={styles["error"]}>
              Could not label the crop: {errorMessage(label.error)}
            </p>
          )}
        </>
      )}
      <ActivitySummary track={track} dogs={dogs} />
    </section>
  );
}

function AutoResult({ identity, dogs }: { identity: TrackIdentity; dogs: readonly Dog[] }) {
  const auto = identity.auto;
  const look = identityLook(auto.status, auto.dogId, dogs);
  const votes = auto.votes;
  return (
    <p className={styles["muted"]}>
      Automatic: {look.text}
      {auto.confidence !== null && ` (${formatPct(auto.confidence, 0)})`}
      {auto.reason !== null && `, ${REASON_TEXT[auto.reason]}`}
      {votes !== null && (
        <>
          . Votes:{" "}
          {Object.entries(votes.dogs)
            .map(
              ([dogId, n]) =>
                `${dogs.find((d) => d.id === Number(dogId))?.name ?? `#${dogId}`} ${n}`,
            )
            .concat([`not ours ${votes.notOurs}`, `unknown ${votes.unknown}`])
            .join(", ")}{" "}
          of {votes.total}
        </>
      )}
    </p>
  );
}

function CropStrip({
  identity,
  dogs,
  blind,
  onLabel,
  busy,
}: {
  identity: TrackIdentity;
  dogs: readonly Dog[];
  blind: boolean;
  onLabel(
    embeddingId: number,
    request: {
      identity: "dog" | "not_ours" | "unsure" | "bad_crop" | null;
      dogId?: number;
    },
  ): void;
  busy: boolean;
}) {
  const embeddings = identity.embeddings ?? [];
  if (embeddings.length === 0) {
    return <p className={styles["muted"]}>No crops were embedded for this track.</p>;
  }
  return (
    <ul className={styles["cropStrip"]} aria-label="Embedding crops">
      {embeddings.map((e) => {
        const vote = e.prediction;
        const voteLook = vote
          ? vote.vote === "dog"
            ? identityLook("dog", vote.dogId, dogs).text
            : vote.vote === "not_ours"
              ? "Not our dog"
              : "Unknown"
          : null;
        return (
          <li key={e.embeddingId} className={styles["cropItem"]}>
            {e.hasImage ? (
              <img src={cropImageUrl(e.embeddingId)} alt="" loading="lazy" />
            ) : (
              <span className={styles["noThumb"]}>Pruned</span>
            )}
            <span className={styles["muted"]}>
              {formatClock(e.tsMs)} · {e.lighting === "ir" ? "IR" : "day"}
            </span>
            {!blind && voteLook !== null && (
              <span className={styles["muted"]}>Vote: {voteLook}</span>
            )}
            {e.label && (
              <span className={styles["muted"]}>
                Labelled:{" "}
                {e.label.identity === "dog"
                  ? identityLook("dog", e.label.dogId, dogs).text
                  : (e.label.identity ?? e.label.posture)}
              </span>
            )}
            <span className={styles["cropButtons"]}>
              {keyDogs(dogs)
                .slice(0, 9)
                .map((d, n) => (
                  <button
                    key={d.id}
                    type="button"
                    disabled={busy}
                    aria-label={`Label crop ${e.embeddingId} as ${d.name}`}
                    aria-pressed={e.label?.identity === "dog" && e.label.dogId === d.id}
                    onClick={() => onLabel(e.embeddingId, { identity: "dog", dogId: d.id })}
                  >
                    {n + 1}
                  </button>
                ))}
              <button
                type="button"
                disabled={busy}
                aria-label={`Label crop ${e.embeddingId} as not our dog`}
                aria-pressed={e.label?.identity === "not_ours"}
                onClick={() => onLabel(e.embeddingId, { identity: "not_ours" })}
              >
                0
              </button>
              <button
                type="button"
                disabled={busy || e.label === null}
                aria-label={`Clear the label of crop ${e.embeddingId}`}
                onClick={() => onLabel(e.embeddingId, { identity: null })}
              >
                Clear
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const STATE_LABEL = { stationary: "Still", walking: "Walking", running: "Running" } as const;

/** Time per activity state of the track's segments. */
export function stateDurations(
  segments: readonly Pick<ActivitySegment, "state" | "startMs" | "endMs">[],
): Record<ActivitySegment["state"], number> {
  const out = { stationary: 0, walking: 0, running: 0 };
  for (const s of segments) out[s.state] += Math.max(0, s.endMs - s.startMs);
  return out;
}

function ActivitySummary({ track, dogs }: { track: TrackDetail; dogs: readonly Dog[] }) {
  const from = track.startMs;
  const to = Math.max(track.endMs ?? track.lastSeenMs, from + 1);
  const segments = useQuery(trackSegmentsQuery(track.cameraId, from, to));
  const interactions = useQuery(trackInteractionsQuery(track.cameraId, from, to));
  const mine = (segments.data ?? []).filter((s) => s.trackId === track.id);
  const total = mine.reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0);
  const durations = stateDurations(mine);
  const playing = (interactions.data ?? []).filter(
    (i) => i.trackA === track.id || i.trackB === track.id,
  );
  if (mine.length === 0 && track.maxSpeed === null && playing.length === 0) return null;

  return (
    <div className={styles["activity"]}>
      <h4>Activity</h4>
      {total > 0 && (
        <>
          <div
            className={styles["activityBar"]}
            role="img"
            aria-label={`Still ${formatDuration(durations.stationary)}, walking ${formatDuration(durations.walking)}, running ${formatDuration(durations.running)}`}
          >
            {(["stationary", "walking", "running"] as const).map((state) => (
              <i
                key={state}
                data-state={state}
                style={{ width: `${(durations[state] / total) * 100}%` }}
              />
            ))}
          </div>
          <p className={styles["muted"]}>
            {(["stationary", "walking", "running"] as const)
              .filter((state) => durations[state] > 0)
              .map((state) => `${STATE_LABEL[state]} ${formatDuration(durations[state])}`)
              .join(", ")}
          </p>
        </>
      )}
      {track.maxSpeed !== null && (
        <p className={styles["muted"]}>
          Top speed {track.maxSpeed.toFixed(1)} body lengths per second
        </p>
      )}
      {playing.length > 0 && (
        <ul className={styles["zones"]} aria-label="Playing">
          {playing.map((p) => {
            const otherTrack = p.trackA === track.id ? p.trackB : p.trackA;
            const otherDog = p.trackA === track.id ? p.dogB : p.dogA;
            return (
              <li key={p.id}>
                Playing with{" "}
                {otherDog !== null ? identityLook("dog", otherDog, dogs).text : "another dog"},{" "}
                {formatClock(p.startMs)} to {formatClock(p.endMs)}{" "}
                <Link to="/events" search={{ track: otherTrack }}>
                  Open track
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
