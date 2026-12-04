import type { Preset } from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { ptzApi, ptzStateQuery } from "../../api/queries.js";
import { Joystick, ZoomButtons } from "./Joystick.js";
import styles from "./Ptz.module.css";
import { usePtzDrive } from "./usePtzDrive.js";

export function PtzPanel({ cameraId }: { cameraId: string }) {
  const client = useQueryClient();
  const state = useQuery(ptzStateQuery(cameraId));
  const [error, setError] = useState<string | null>(null);
  const onError = useCallback((message: string) => setError(message), []);
  const drive = usePtzDrive(cameraId, onError);
  const [name, setName] = useState("");

  const invalidate = () => client.invalidateQueries({ queryKey: queryKeys.ptz.camera(cameraId) });
  const onMutationError = (e: unknown) => setError(errorMessage(e));

  const gotoPreset = useMutation({
    mutationFn: (presetId: number) => ptzApi.gotoPreset(cameraId, presetId),
    onError: onMutationError,
  });
  const createPreset = useMutation({
    mutationFn: (presetName: string) => ptzApi.createPreset(cameraId, presetName),
    onSuccess: () => {
      setName("");
      return invalidate();
    },
    onError: onMutationError,
  });
  const deletePreset = useMutation({
    mutationFn: (presetId: number) => ptzApi.deletePreset(cameraId, presetId),
    onSuccess: invalidate,
    onError: onMutationError,
  });

  const onSave = (ev: FormEvent) => {
    ev.preventDefault();
    const trimmed = name.trim();
    if (trimmed) createPreset.mutate(trimmed);
  };

  const onDelete = (preset: Preset) => {
    if (window.confirm(`Delete preset "${preset.name}"?`)) deletePreset.mutate(preset.id);
  };

  const moving = state.data?.moving ?? false;
  const position = state.data?.position;

  return (
    <section className={styles["panel"]} aria-label="Pan, tilt and zoom">
      <div className={styles["controls"]}>
        <Joystick drive={drive} />
        <ZoomButtons drive={drive} />
      </div>
      <p className={styles["meta"]} aria-live="polite">
        {moving ? <span className={styles["moving"]}>Moving…</span> : "Still"}
        {position && (
          <span>
            {" "}
            · pan {position.pan.toFixed(2)} tilt {position.tilt.toFixed(2)} zoom{" "}
            {position.zoom.toFixed(2)}
          </span>
        )}
      </p>
      {error && (
        <p className={styles["error"]} role="alert">
          {error}{" "}
          <button type="button" className="link" onClick={() => setError(null)}>
            dismiss
          </button>
        </p>
      )}
      <h3>Presets</h3>
      {state.isPending && <p className={styles["meta"]}>Loading presets…</p>}
      {state.isError && <p className={styles["error"]}>{errorMessage(state.error)}</p>}
      {state.data && state.data.presets.length === 0 && (
        <p className={styles["meta"]}>No presets yet.</p>
      )}
      <ul className={styles["presets"]}>
        {state.data?.presets.map((preset) => (
          <li key={preset.id}>
            <button
              type="button"
              onClick={() => gotoPreset.mutate(preset.id)}
              disabled={gotoPreset.isPending}
            >
              {preset.name}
            </button>
            <button
              type="button"
              className="danger"
              aria-label={`Delete preset ${preset.name}`}
              onClick={() => onDelete(preset)}
              disabled={deletePreset.isPending}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <form className={styles["save"]} onSubmit={onSave}>
        <input
          aria-label="New preset name"
          placeholder="Name for current position"
          maxLength={64}
          value={name}
          onChange={(ev) => setName(ev.target.value)}
        />
        <button type="submit" disabled={!name.trim() || createPreset.isPending}>
          Save preset
        </button>
      </form>
    </section>
  );
}
