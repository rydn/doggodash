// Captions section of the settings form (phase 6; providers: docs/summaries-design.md 8.7): who
// writes a short caption for longer events and barks (the local vision-language model, Google
// Gemini or nobody). Off by default. Saved through PATCH /api/vlm/settings (not PATCH
// /api/settings), after the other settings. Gemini is chosen only through the privacy notice
// (ProviderNotice), which marks the draft so the save sends geminiAcknowledge. The Gemini key, the
// connection test and the status are immediate actions, not part of the draft. The key is
// write-only: it lives in the password input until Save key, which clears the input; it is never
// in React state, a query, a mutation's variables or a log.
import {
  apiRoutes,
  captionsOn,
  GEMINI_MAX_CALLS_PER_DAY_MAX,
  GEMINI_MEDIA_RESOLUTIONS,
  type GeminiMediaResolution,
  type GeminiSettings,
  geminiKeyBodySchema,
  type VlmProvider,
  type VlmSettings,
  type VlmSettingsPatch,
  type VlmStatus,
  type VlmTestResult,
  vlmSettingsSchema,
} from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { captionSourceLabel } from "../../components/captions/caption-math.js";
import { vlmStatusQuery } from "../../components/captions/queries.js";
import { Button, SegmentedControl, type SegmentOption } from "../../components/ui/index.js";
import { formatClock } from "../../components/ui/time.js";
import common from "../storage/Storage.module.css";
import { rawValue, shownValue } from "./IdentityFields.js";
import { ProviderNotice } from "./ProviderNotice.js";
import styles from "./Settings.module.css";

type BoolKey = "enabled" | "captionTracks" | "captionBarks" | "digestProse";
type NumberKey = "minEventSeconds" | "maxJobsPerHour" | "idleStopMinutes" | "weakLabelMinScore";
type GeminiKey = "model" | "maxCallsPerDay" | "mediaResolution" | "sendWholeFrames";

const BOOL_KEYS: readonly BoolKey[] = ["enabled", "captionTracks", "captionBarks", "digestProse"];
const GEMINI_KEYS: readonly GeminiKey[] = [
  "model",
  "maxCallsPerDay",
  "mediaResolution",
  "sendWholeFrames",
];

const NUMBER_FIELDS: readonly {
  key: NumberKey;
  label: string;
  min: number;
  max: number;
  step: number | "any";
}[] = [
  { key: "minEventSeconds", label: "Caption events of at least (s)", min: 1, max: 600, step: 1 },
  { key: "maxJobsPerHour", label: "Most captions per hour", min: 1, max: 120, step: 1 },
  {
    key: "idleStopMinutes",
    label: "Stop the local model after idle (min)",
    min: 1,
    max: 240,
    step: 1,
  },
  {
    key: "weakLabelMinScore",
    label: "Caption score that counts as a training hint (0.5-1)",
    min: 0.5,
    max: 1,
    step: 0.01,
  },
];

const MEDIA_RESOLUTION_LABELS: Readonly<Record<GeminiMediaResolution, string>> = {
  low: "Low (fewer tokens, less detail)",
  medium: "Medium",
};

/** What the picker shows: the provider while captions are on, else Off. */
export function pickedProvider(s: Pick<VlmSettings, "enabled" | "provider">): VlmProvider {
  return captionsOn(s) ? s.provider : "off";
}

/** The VLM fields of `next` that differ from `current`, or null. */
export function vlmPatch(current: VlmSettings, next: VlmSettings): VlmSettingsPatch | null {
  const patch: VlmSettingsPatch = {};
  for (const key of BOOL_KEYS) {
    if (current[key] !== next[key]) patch[key] = next[key];
  }
  for (const { key } of NUMBER_FIELDS) {
    if (!Object.is(current[key], next[key])) patch[key] = next[key];
  }
  if (current.provider !== next.provider) patch.provider = next.provider;
  const gemini: NonNullable<VlmSettingsPatch["gemini"]> = {};
  for (const key of GEMINI_KEYS) {
    if (!Object.is(current.gemini[key], next.gemini[key])) {
      (gemini as Record<GeminiKey, unknown>)[key] = next.gemini[key];
    }
  }
  if (Object.keys(gemini).length > 0) patch.gemini = gemini;
  // The draft is marked only by accepting the privacy notice; the server stamps the real time.
  if (
    next.provider === "gemini" &&
    current.gemini.acknowledgedMs === null &&
    next.gemini.acknowledgedMs !== null
  ) {
    patch.geminiAcknowledge = true;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Why the VLM settings cannot be saved, or null. */
export function vlmProblem(s: VlmSettings): string | null {
  if (s.provider === "gemini" && s.gemini.acknowledgedMs === null) {
    return "Read and accept the Google Gemini notice before choosing Gemini.";
  }
  return vlmSettingsSchema.safeParse(s).success
    ? null
    : "Some caption values are empty or out of range.";
}

/** What a connection test result means, in words (fixed text per reason). */
export function vlmTestText(r: VlmTestResult): string {
  const who = captionSourceLabel(r);
  switch (r.reason) {
    case "ok":
      return `Works: ${who}${r.latencyMs !== null ? ` answered in ${(r.latencyMs / 1000).toFixed(1)} s` : ""}.`;
    case "no_key":
      return "No Gemini API key is set.";
    case "auth_failed":
      return "Google refused the API key or billing.";
    case "rate_limited":
      return `${who} is rate limited; try again later.`;
    case "unavailable":
      return `${who} could not be reached.`;
    case "bad_answer":
      return `${who} answered, but not in the expected form.`;
    case "cloud_disabled":
      return "Gemini is turned off on this host (vlm.gemini.allow in the server config).";
    case "no_model":
      return "The local model or its server is not installed.";
    case "timeout":
      return `${who} did not answer in time.`;
  }
}

/** The Gemini usage line: calls in the last 24 h against the cap, and tokens. */
export function geminiUsageText(g: VlmStatus["gemini"]): string {
  return `${g.calls24h} of ${g.cap} calls in the last 24 h (${g.inputTokens24h} tokens in, ${g.outputTokens24h} out).`;
}

/** A Gemini problem worth an alert (only while Gemini is the active provider), or null. */
export function geminiAlert(s: VlmStatus, nowMs: number): string | null {
  if (s.provider !== "gemini") return null;
  switch (s.state) {
    case "auth_failed":
      return "Google refused the API key or billing. Captions are paused until a working key is saved.";
    case "no_key":
      return "No API key is set: captions wait until one is saved.";
    case "daily_cap":
      return "The daily call limit is reached: captions wait until calls drop below it.";
    case "cloud_disabled":
      return "Gemini is turned off on this host (vlm.gemini.allow in the server config).";
    default:
      break;
  }
  if (s.gemini.backoffUntilMs !== null && s.gemini.backoffUntilMs > nowMs) {
    return `Waiting after errors from Gemini until ${formatClock(s.gemini.backoffUntilMs)}.`;
  }
  return null;
}

/** The write-only Gemini key: a never prefilled password input, Save key and Remove key. */
function GeminiKeyField({ keySet }: { keySet: boolean | null }) {
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refreshStatus = () => client.invalidateQueries({ queryKey: queryKeys.vlm.status() });
  // No mutation variables: the key is read from the input and the input is cleared at once.
  const save = useMutation({
    mutationFn: async () => {
      const el = input.current;
      const key = el?.value.trim() ?? "";
      if (el) el.value = "";
      if (key === "") throw new Error("Paste a key first.");
      if (!geminiKeyBodySchema.safeParse({ key }).success) {
        throw new Error("That is not a valid key: printable characters only, no spaces.");
      }
      await apiRequest(apiRoutes.vlm.putGeminiKey, { body: { key } });
    },
    onMutate: () => setNotice(null),
    onSuccess: () => setNotice("Key saved."),
    onSettled: refreshStatus,
  });
  const remove = useMutation({
    mutationFn: () => apiRequest(apiRoutes.vlm.deleteGeminiKey),
    onMutate: () => setNotice(null),
    onSuccess: () => setNotice("Key removed."),
    onSettled: refreshStatus,
  });
  const busy = save.isPending || remove.isPending;
  const error = save.error ?? remove.error;
  return (
    <div>
      <p>
        API key: <strong>{keySet === null ? "checking…" : keySet ? "Key set" : "Not set"}</strong>
      </p>
      <p className={`${styles["help"]} ${common["muted"]}`}>
        Stored on the server in secrets/gemini-api-key under the data folder (mode 0600). It is
        never shown again, never sent anywhere but Google, and never logged.
      </p>
      <div className={styles["fields"]}>
        <label>
          {keySet ? "Replace the key" : "Gemini API key"}
          <input
            ref={input}
            type="password"
            name="gemini-api-key"
            autoComplete="off"
            spellCheck={false}
            defaultValue=""
            onKeyDown={(e) => {
              // Enter saves the key, not the whole settings form around it.
              if (e.key === "Enter") {
                e.preventDefault();
                save.mutate();
              }
            }}
          />
        </label>
      </div>
      <div className={styles["actions"]}>
        <Button disabled={busy} onClick={() => save.mutate()}>
          Save key
        </Button>
        <Button variant="ghost" disabled={busy || keySet === false} onClick={() => remove.mutate()}>
          Remove key
        </Button>
      </div>
      {notice && (
        <p role="status" className={common["muted"]}>
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className={common["error"]}>
          Could not change the key: {errorMessage(error)}
        </p>
      )}
    </div>
  );
}

/** "Test connection": one synthetic-image call to the chosen provider (never footage). */
function TestButton({
  provider,
  needsSave,
}: {
  provider: "local" | "gemini";
  /** The notice is accepted in the draft only: the server refuses a Gemini test until saved. */
  needsSave: boolean;
}) {
  const test = useMutation({
    mutationFn: () => apiRequest(apiRoutes.vlm.test, { body: { provider } }),
  });
  const result = test.data && test.data.provider === provider ? test.data : null;
  return (
    <div className={styles["actions"]}>
      <Button disabled={test.isPending || needsSave} onClick={() => test.mutate()}>
        {test.isPending ? "Testing…" : "Test connection"}
      </Button>
      {needsSave && (
        <span className={common["muted"]}>Save the settings first to test Google Gemini.</span>
      )}
      {result && (
        <span role="status" className={result.ok ? undefined : common["error"]}>
          {vlmTestText(result)}
        </span>
      )}
      {test.isError && (
        <span role="alert" className={common["error"]}>
          Test failed: {errorMessage(test.error)}
        </span>
      )}
    </div>
  );
}

export function VlmFields({
  value,
  savedAcknowledged = true,
  onChange,
}: {
  value: VlmSettings;
  /** Whether the saved settings (not the draft) hold the Gemini notice acknowledgement. */
  savedAcknowledged?: boolean;
  onChange: (next: VlmSettings) => void;
}) {
  const status = useQuery(vlmStatusQuery());
  const [noticeOpen, setNoticeOpen] = useState(false);
  const picked = pickedProvider(value);
  const off = picked === "off";
  // Unknown status (loading or failed): do not block a choice the server will check anyway.
  const localSupported = status.data?.localSupported ?? true;
  const geminiAllowed = status.data?.gemini.allowed ?? true;

  const setGemini = (patch: Partial<GeminiSettings>) =>
    onChange({ ...value, gemini: { ...value.gemini, ...patch } });
  const pick = (next: VlmProvider) => {
    if (next === "off") onChange({ ...value, enabled: false });
    else if (next === "local") onChange({ ...value, enabled: true, provider: "local" });
    else if (value.gemini.acknowledgedMs !== null) {
      onChange({ ...value, enabled: true, provider: "gemini" });
    } else setNoticeOpen(true);
  };
  const accept = () => {
    setNoticeOpen(false);
    onChange({
      ...value,
      enabled: true,
      provider: "gemini",
      gemini: { ...value.gemini, acknowledgedMs: Date.now() },
    });
  };

  const options: SegmentOption<VlmProvider>[] = [
    { value: "off", label: "Off" },
    // Local stays selectable where it is not supported (design 8.5): a host with a working
    // llama-server can still use it; the warning below says so and the server reports the state.
    { value: "local", label: "Local" },
    { value: "gemini", label: "Google Gemini", disabled: !geminiAllowed && picked !== "gemini" },
  ];
  const check = (key: BoolKey, label: string, disabled = false) => (
    <label>
      <input
        type="checkbox"
        checked={value[key]}
        disabled={disabled}
        onChange={(e) => onChange({ ...value, [key]: e.target.checked })}
      />{" "}
      {label}
    </label>
  );
  const alert = status.data ? geminiAlert(status.data, Date.now()) : null;

  return (
    <>
      <h2>Auto captions</h2>
      <p className={common["muted"]}>
        A vision-language model writes one sentence about longer events and barks. Captions are
        notes: they can be wrong and never hide anything. Their state is on the{" "}
        <Link to="/health">health page</Link>.
      </p>
      <SegmentedControl
        label="Who writes captions"
        options={options}
        value={picked}
        onChange={pick}
        block
      />
      {!localSupported && (
        <p className={`${styles["help"]} ${common["muted"]}`}>
          Local is not supported on this machine: the bundled local model needs a Mac with Apple
          silicon or a Linux x64 host. You can still pick it if a llama-server runs here; the health
          page shows whether it works.
        </p>
      )}
      {!geminiAllowed && (
        <p className={`${styles["help"]} ${common["muted"]}`}>
          Google Gemini is turned off on this host (vlm.gemini.allow in the server config).
        </p>
      )}
      {picked === "local" && (
        <p className={`${styles["help"]} ${common["muted"]}`}>
          The model runs on this computer only when there is work and stops when idle. Nothing
          leaves the machine. It needs the model installed.
        </p>
      )}
      <ProviderNotice
        open={noticeOpen}
        cap={value.gemini.maxCallsPerDay}
        onAccept={accept}
        onCancel={() => setNoticeOpen(false)}
      />

      {picked === "gemini" && (
        <section aria-label="Google Gemini">
          <h3>Google Gemini</h3>
          <p className={`${styles["help"]} ${common["muted"]}`}>
            Cropped still frames go to Google for each caption (you accepted the notice). Held-out
            spans are never sent.
          </p>
          {alert && (
            <p role="alert" className={common["error"]}>
              {alert}
            </p>
          )}
          {status.data && <p className={common["muted"]}>{geminiUsageText(status.data.gemini)}</p>}
          <GeminiKeyField keySet={status.data ? status.data.gemini.keySet : null} />
          <div className={styles["fields"]}>
            <label>
              Model
              <input
                type="text"
                required
                spellCheck={false}
                autoCapitalize="off"
                value={value.gemini.model}
                onChange={(e) => setGemini({ model: e.target.value.trim() })}
              />
            </label>
            <label>
              Most Gemini calls per day
              <input
                type="number"
                min={1}
                max={GEMINI_MAX_CALLS_PER_DAY_MAX}
                step={1}
                required
                value={shownValue(value.gemini.maxCallsPerDay)}
                onChange={(e) => setGemini({ maxCallsPerDay: rawValue(e.target.value) })}
              />
            </label>
            <label>
              Image detail
              <select
                value={value.gemini.mediaResolution}
                onChange={(e) =>
                  setGemini({ mediaResolution: e.target.value as GeminiMediaResolution })
                }
              >
                {GEMINI_MEDIA_RESOLUTIONS.map((r) => (
                  <option key={r} value={r}>
                    {MEDIA_RESOLUTION_LABELS[r]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className={styles["checks"]}>
            <label>
              <input
                type="checkbox"
                checked={value.gemini.sendWholeFrames}
                onChange={(e) => setGemini({ sendWholeFrames: e.target.checked })}
              />{" "}
              Send whole frames for barks without a dog box
            </label>
          </div>
          <p className={`${styles["help"]} ${common["muted"]}`}>
            Off (recommended): a bark with no tracked dog is not captioned, because the whole frame
            may show people, the street or a neighbour's garden. On: the whole frame is sent.
          </p>
        </section>
      )}

      {!off && (
        <TestButton
          provider={picked === "gemini" ? "gemini" : "local"}
          needsSave={picked === "gemini" && !savedAcknowledged}
        />
      )}

      <div className={styles["checks"]}>
        {check("captionTracks", "Caption dog events", off)}
        {check("captionBarks", "Caption barks", off)}
        {check("digestProse", "Write the digest as prose", off)}
      </div>
      <p className={`${styles["help"]} ${common["muted"]}`}>
        Prose: the chosen provider rewrites the daily digest's text (names replaced by placeholders,
        never frames). The facts and numbers stay as they are.
      </p>
      <div className={styles["fields"]}>
        {NUMBER_FIELDS.map((f) => (
          <label key={f.key}>
            {f.label}
            <input
              type="number"
              min={f.min}
              max={f.max}
              step={f.step}
              required
              disabled={off}
              value={shownValue(value[f.key])}
              onChange={(e) => onChange({ ...value, [f.key]: rawValue(e.target.value) })}
            />
          </label>
        ))}
      </div>
    </>
  );
}
