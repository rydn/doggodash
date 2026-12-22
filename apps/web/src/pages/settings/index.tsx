// Settings: retention and free-space thresholds, footage retention rules per camera (saved via
// /api/storage/retention after the settings), notification toggles with a test button,
// analytics (detection, event retention), behaviour, auto captions (saved via /api/vlm/settings
// last), change password and log out. Mobile first: one column
// of section cards with 44px controls and a sticky Save bar above the tab bar; from 640px each
// field is a label/control row.
import {
  apiRoutes,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type RetentionResponse,
  type RetentionSettingsPatch,
  type Settings,
  type SettingsPatch,
  type VlmSettingsPatch,
} from "@doggodash/shared/api";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { camerasQuery } from "../../api/queries.js";
import common from "../storage/Storage.module.css";
import { AnalyticsFields, analyticsPatch, analyticsProblem } from "./AnalyticsFields.js";
import { BehaviourFields, behaviourPatch, behaviourProblem } from "./BehaviourFields.js";
import { IdentityFields, identityPatch, identityProblem } from "./IdentityFields.js";
import {
  effectiveRetention,
  type RetentionDraft,
  RetentionFields,
  retentionPatch,
  retentionProblem,
  retentionQuery,
} from "./RetentionFields.js";
import styles from "./Settings.module.css";
import { StatsFields, statsPatch, statsProblem } from "./StatsFields.js";
import { VlmFields, vlmPatch, vlmProblem } from "./VlmFields.js";

export const settingsQuery = () =>
  queryOptions({
    queryKey: [...queryKeys.system.all(), "settings"] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.system.getSettings, { signal }),
  });

/** The fields of `next` that differ from `current`, or null when nothing changed. */
export function settingsPatch(current: Settings, next: Settings): SettingsPatch | null {
  const patch: SettingsPatch = {};
  if (next.retentionDays !== current.retentionDays) patch.retentionDays = next.retentionDays;
  if (next.minFreeGib !== current.minFreeGib) patch.minFreeGib = next.minFreeGib;
  if (next.minFreePercent !== current.minFreePercent) patch.minFreePercent = next.minFreePercent;
  const notify: NonNullable<SettingsPatch["notify"]> = {};
  for (const key of [
    "cameraOffline",
    "diskLow",
    "recorderDegraded",
    "anomalies",
    "longBark",
    "unknownAnimal",
    "dailyDigest",
  ] as const) {
    if (next.notify[key] !== current.notify[key]) notify[key] = next.notify[key];
  }
  if (Object.keys(notify).length > 0) patch.notify = notify;
  const analytics = analyticsPatch(current.analytics, next.analytics);
  const identity = identityPatch(current.analytics.identity, next.analytics.identity);
  const behaviour = behaviourPatch(current.analytics.behaviour, next.analytics.behaviour);
  if (analytics || identity || behaviour) {
    patch.analytics = {
      ...analytics,
      ...(identity && { identity }),
      ...(behaviour && { behaviour }),
    };
  }
  const stats = statsPatch(current.stats, next.stats);
  if (stats) patch.stats = stats;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** The hours of the evening digest select. */
const DIGEST_HOURS = Array.from({ length: 24 }, (_, h) => h);

/** Why a password change cannot be sent yet, or null. */
export function validatePasswordChange(
  current: string,
  next: string,
  confirm: string,
): string | null {
  if (current.length === 0) return "Enter your current password.";
  if (next.length < PASSWORD_MIN_LENGTH) {
    return `The new password needs at least ${PASSWORD_MIN_LENGTH} characters.`;
  }
  if (next.length > PASSWORD_MAX_LENGTH) return "The new password is too long.";
  if (next !== confirm) return "The new passwords do not match.";
  if (next === current) return "The new password is the same as the current one.";
  return null;
}

const NOTIFY_LABELS: Record<keyof Settings["notify"], string> = {
  cameraOffline: "Camera goes offline or comes back",
  diskLow: "Disk space is low or the volume is missing",
  recorderDegraded: "Recorder falls back to the sub stream",
  anomalies: "Statistics: anomalies detected",
  longBark: "Statistics: long barking detected",
  unknownAnimal: "Statistics: unknown animal detected",
  dailyDigest: "Evening digest of the day",
};

export function SettingsPage() {
  const settings = useQuery(settingsQuery());
  const retention = useQuery(retentionQuery());
  return (
    <div className={common["page"]}>
      <h1>Settings</h1>
      {settings.isPending && <p className={common["muted"]}>Loading…</p>}
      {settings.isError && (
        <p role="alert" className={common["error"]}>
          Could not load settings: {errorMessage(settings.error)}
        </p>
      )}
      {settings.data && (
        <SettingsForm
          current={settings.data}
          retention={retention.data}
          retentionError={retention.isError ? errorMessage(retention.error) : null}
        />
      )}
      <PasswordForm />
      <section className={common["card"]} aria-label="Session">
        <h2>Session</h2>
        <LogoutButton />
      </section>
    </div>
  );
}

function SettingsForm({
  current,
  retention,
  retentionError,
}: {
  current: Settings;
  /** undefined while loading or when it failed. */
  retention: RetentionResponse | undefined;
  retentionError: string | null;
}) {
  const client = useQueryClient();
  const cameras = useQuery(camerasQuery());
  const nameOf = (id: string) => cameras.data?.find((c) => c.id === id)?.name ?? id;
  const [draft, setDraft] = useState<Settings>(current);
  useEffect(() => setDraft(current), [current]);
  const savedRetention: RetentionDraft = retention?.custom ? retention.settings : null;
  const [retentionDraft, setRetentionDraft] = useState<RetentionDraft>(savedRetention);
  useEffect(() => setRetentionDraft(retention?.custom ? retention.settings : null), [retention]);

  const patch = settingsPatch(current, draft);
  // The defaults follow retentionDays, and the settings are saved first: compare with the draft's.
  const retPatch = retention
    ? retentionPatch(savedRetention, retentionDraft, draft.retentionDays)
    : null;
  // The VLM settings are not part of PATCH /api/settings: their own route, saved last.
  const vlmChange = vlmPatch(current.vlm, draft.vlm);
  const dirty = patch !== null || retPatch !== null || vlmChange !== null;
  const problem =
    identityProblem(draft.analytics.identity) ??
    behaviourProblem(draft.analytics.behaviour) ??
    vlmProblem(draft.vlm) ??
    analyticsProblem(draft.analytics) ??
    statsProblem(draft.stats) ??
    // Saved rules too: lowering eventRetentionDays must not leave modeDays above it.
    (retentionDraft !== null
      ? retentionProblem(
          effectiveRetention(retentionDraft, draft.retentionDays),
          draft.analytics.eventRetentionDays,
          nameOf,
        )
      : null);

  // Settings first (eventRetentionDays bounds the retention rules), then the retention rules.
  // Each step updates its query on success, so a failed second step keeps only its own draft.
  const save = useMutation({
    mutationFn: async (body: {
      settings: SettingsPatch | null;
      retention: RetentionSettingsPatch | null;
      vlm: VlmSettingsPatch | null;
    }) => {
      if (body.settings) {
        const saved = await apiRequest(apiRoutes.system.patchSettings, { body: body.settings });
        client.setQueryData(settingsQuery().queryKey, saved);
      }
      if (body.retention) {
        const saved = await apiRequest(apiRoutes.storage.patchRetention, { body: body.retention });
        client.setQueryData(retentionQuery().queryKey, saved);
      }
      if (body.vlm) {
        const vlm = await apiRequest(apiRoutes.vlm.patchSettings, { body: body.vlm });
        client.setQueryData(settingsQuery().queryKey, (prev) => (prev ? { ...prev, vlm } : prev));
      }
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: queryKeys.storage.all() });
      void client.invalidateQueries({ queryKey: queryKeys.vlm.status() });
    },
  });
  const test = useMutation({ mutationFn: () => apiRequest(apiRoutes.system.testNotification) });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (dirty && !problem) save.mutate({ settings: patch, retention: retPatch, vlm: vlmChange });
  };
  const number = (key: "retentionDays" | "minFreeGib" | "minFreePercent") => ({
    value: Number.isFinite(draft[key]) ? draft[key] : "",
    onChange: (e: { target: { value: string } }) =>
      setDraft((d) => ({
        ...d,
        [key]: e.target.value === "" ? Number.NaN : Number(e.target.value),
      })),
  });

  return (
    <form className={styles["form"]} onSubmit={onSubmit} aria-label="Settings">
      <section className={common["card"]} aria-label="Recordings">
        <h2>Recordings</h2>
        <div className={styles["fields"]}>
          <label>
            Keep footage for (days)
            <input type="number" min={1} max={365} step={1} required {...number("retentionDays")} />
          </label>
          <label>
            Keep at least this much free (GiB)
            <input type="number" min={0} step="any" required {...number("minFreeGib")} />
          </label>
          <label>
            Keep at least this share free (%)
            <input
              type="number"
              min={0}
              max={90}
              step="any"
              required
              {...number("minFreePercent")}
            />
          </label>
        </div>
        <p className={common["muted"]}>
          The oldest footage is deleted early when free space falls below the larger of the two
          limits.
        </p>
      </section>

      <section className={common["card"]} aria-label="Footage retention">
        {retention ? (
          <RetentionFields
            value={retentionDraft}
            custom={retention.custom}
            retentionDays={draft.retentionDays}
            eventRetentionDays={draft.analytics.eventRetentionDays}
            protectBarkFootage={retention.protectBarkFootage}
            cameras={cameras.data ?? []}
            onChange={setRetentionDraft}
          />
        ) : (
          <>
            <h2>Footage retention</h2>
            {retentionError ? (
              <p className={common["error"]}>
                Could not load the retention rules: {retentionError}
              </p>
            ) : (
              <p className={common["muted"]}>Loading…</p>
            )}
          </>
        )}
      </section>

      <section className={common["card"]} aria-label="Notifications">
        <h2>Notifications</h2>
        <div className={styles["checks"]}>
          {(Object.keys(NOTIFY_LABELS) as (keyof Settings["notify"])[]).map((key) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={draft.notify[key]}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setDraft((d) => ({ ...d, notify: { ...d.notify, [key]: checked } }));
                }}
              />{" "}
              {NOTIFY_LABELS[key]}
            </label>
          ))}
        </div>
        <div className={styles["fields"]}>
          <label>
            Send the evening digest at
            <select
              value={draft.stats.digestHour}
              disabled={!draft.notify.dailyDigest}
              onChange={(e) => {
                const digestHour = Number(e.target.value);
                setDraft((d) => ({ ...d, stats: { ...d.stats, digestHour } }));
              }}
            >
              {DIGEST_HOURS.map((h) => (
                <option key={h} value={h}>
                  {`${String(h).padStart(2, "0")}:00`}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className={common["muted"]}>
          The evening digest sums up the day at that hour (stats timezone). To have it written as
          prose too, turn on "Write the digest as prose" under Auto captions.
        </p>
        <div className={styles["actions"]}>
          <button type="button" onClick={() => test.mutate()} disabled={test.isPending}>
            Send test notification
          </button>
          {test.isSuccess && <span className={common["muted"]}>Test notification sent.</span>}
        </div>
        {test.isError && (
          <p role="alert" className={common["error"]}>
            Test notification failed: {errorMessage(test.error)}
          </p>
        )}
      </section>

      <section className={common["card"]} aria-label="Analytics settings">
        <AnalyticsFields
          value={draft.analytics}
          onChange={(analytics) => setDraft((d) => ({ ...d, analytics }))}
        />
      </section>
      <section className={common["card"]} aria-label="Dog identity settings">
        <IdentityFields
          value={draft.analytics.identity}
          onChange={(identity) =>
            setDraft((d) => ({ ...d, analytics: { ...d.analytics, identity } }))
          }
        />
      </section>
      <section className={common["card"]} aria-label="Behaviour settings">
        <BehaviourFields
          value={draft.analytics.behaviour}
          onChange={(behaviour) =>
            setDraft((d) => ({ ...d, analytics: { ...d.analytics, behaviour } }))
          }
        />
      </section>
      <section className={common["card"]} aria-label="Auto caption settings">
        <VlmFields
          value={draft.vlm}
          savedAcknowledged={current.vlm.gemini.acknowledgedMs !== null}
          onChange={(vlm) => setDraft((d) => ({ ...d, vlm }))}
        />
      </section>
      <section className={common["card"]} aria-label="Statistics settings">
        <StatsFields value={draft.stats} onChange={(stats) => setDraft((d) => ({ ...d, stats }))} />
      </section>

      <div className={styles["saveBar"]}>
        {problem && (
          <p role="alert" className={common["error"]}>
            {problem}
          </p>
        )}
        {save.isError && (
          <p role="alert" className={common["error"]}>
            Could not save: {errorMessage(save.error)}
          </p>
        )}
        <div className={styles["saveActions"]}>
          <span className={common["muted"]}>
            {dirty ? "Unsaved changes" : save.isSuccess ? "Saved." : "No changes"}
          </span>
          <button
            type="button"
            disabled={!dirty}
            onClick={() => {
              setDraft(current);
              setRetentionDraft(savedRetention);
            }}
          >
            Reset
          </button>
          <button
            type="submit"
            className="primary"
            disabled={!dirty || problem !== null || save.isPending}
          >
            Save
          </button>
        </div>
      </div>
    </form>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [touched, setTouched] = useState(false);
  const problem = validatePasswordChange(current, next, confirm);

  const change = useMutation({
    mutationFn: () =>
      apiRequest(apiRoutes.auth.changePassword, {
        body: { currentPassword: current, newPassword: next },
      }),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setConfirm("");
      setTouched(false);
    },
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!problem) change.mutate();
  };

  return (
    <form className={common["card"]} onSubmit={onSubmit} aria-label="Change password">
      <h2>Change password</h2>
      <div className={styles["fields"]}>
        <label>
          Current password
          <input
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </label>
        <label>
          New password
          <input
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </label>
        <label>
          Repeat new password
          <input
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </label>
      </div>
      {touched && problem && (
        <p role="alert" className={common["error"]}>
          {problem}
        </p>
      )}
      {change.isError && (
        <p role="alert" className={common["error"]}>
          {change.error instanceof ApiError && change.error.status === 401
            ? "The current password is wrong."
            : errorMessage(change.error)}
        </p>
      )}
      {change.isSuccess && (
        <p className={common["muted"]}>Password changed. Your other sessions were signed out.</p>
      )}
      <div className={styles["actions"]}>
        <button type="submit" className="primary" disabled={change.isPending}>
          Change password
        </button>
      </div>
    </form>
  );
}

function LogoutButton() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const logout = useMutation({
    mutationFn: () => apiRequest(apiRoutes.auth.logout),
    onSettled: async () => {
      client.clear();
      await navigate({ to: "/login" });
    },
  });
  return (
    <button
      type="button"
      className="danger"
      onClick={() => logout.mutate()}
      disabled={logout.isPending}
    >
      Log out
    </button>
  );
}
