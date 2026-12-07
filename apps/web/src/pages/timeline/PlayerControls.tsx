// Overlay controls for the recorded-footage player: play/pause (large centre button), back and
// forward 10 s, wall clock, mute + volume (the slider is hidden on phones, where volume is a
// hardware control), speed (phones; the toolbar has it on larger screens) and full screen. The
// bar hides after 3 s of playing and comes back on pointer activity or keyboard focus.
import { useCallback, useEffect, useRef, useState } from "react";
import { cx, Icon, IconButton } from "../../components/ui/index.js";
import styles from "./Timeline.module.css";
import { formatClock } from "./timeline-math.js";

export const CONTROLS_HIDE_MS = 3000;
export const STEP_MS = 10_000;
export const PLAYBACK_AUDIO_KEY = "dd.playback.audio";

export interface PlaybackAudio {
  muted: boolean;
  /** 0..1 */
  volume: number;
}

const DEFAULT_AUDIO: PlaybackAudio = { muted: false, volume: 1 };

export function readPlaybackAudio(): PlaybackAudio {
  try {
    const raw = localStorage.getItem(PLAYBACK_AUDIO_KEY);
    if (!raw) return DEFAULT_AUDIO;
    const parsed = JSON.parse(raw) as Partial<PlaybackAudio>;
    const volume =
      typeof parsed.volume === "number" && Number.isFinite(parsed.volume)
        ? Math.min(1, Math.max(0, parsed.volume))
        : DEFAULT_AUDIO.volume;
    return { muted: parsed.muted === true, volume };
  } catch {
    return DEFAULT_AUDIO;
  }
}

function writePlaybackAudio(audio: PlaybackAudio): void {
  try {
    localStorage.setItem(PLAYBACK_AUDIO_KEY, JSON.stringify(audio));
  } catch {
    // Storage unavailable (private mode): the setting lasts for this page only.
  }
}

/** Muted + volume for recorded playback, remembered in localStorage. */
export function usePlaybackAudio(): PlaybackAudio & {
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;
} {
  const [audio, setAudio] = useState(readPlaybackAudio);
  const update = useCallback((patch: Partial<PlaybackAudio>) => {
    setAudio((prev) => {
      const next = { ...prev, ...patch };
      writePlaybackAudio(next);
      return next;
    });
  }, []);
  return {
    ...audio,
    setMuted: useCallback((muted: boolean) => update({ muted }), [update]),
    setVolume: useCallback((volume: number) => update({ volume }), [update]),
  };
}

interface FullscreenVideo extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
}

export interface PlayerControlsProps {
  /** The element that goes full screen (video + controls). */
  stage: () => HTMLElement | null;
  video: () => HTMLVideoElement | null;
  /** Nothing loaded yet: transport disabled. */
  disabled: boolean;
  paused: boolean;
  loading: boolean;
  wallMs: number | null;
  onTogglePause(): void;
  onStep(deltaMs: number): void;
  muted: boolean;
  onMutedChange(muted: boolean): void;
  volume: number;
  onVolumeChange(volume: number): void;
  /** Muted by the autoplay policy: show "Tap for sound". */
  mutedByPolicy: boolean;
  onUnmutePolicy(): void;
  rate: number;
  rates: readonly number[];
  onRateChange?(rate: number): void;
}

export function PlayerControls(props: PlayerControlsProps) {
  const { paused, disabled, muted, mutedByPolicy } = props;
  const [awake, setAwake] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wake = useCallback(() => {
    setAwake(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setAwake(false), CONTROLS_HIDE_MS);
  }, []);

  useEffect(() => {
    wake();
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [wake]);

  const shown = awake || paused || disabled;
  const canFullscreen =
    document.fullscreenEnabled === true ||
    typeof (props.video() as FullscreenVideo | null)?.webkitEnterFullscreen === "function";

  const fullscreen = () => {
    const stage = props.stage();
    const video = props.video() as FullscreenVideo | null;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (document.fullscreenEnabled && stage) {
      void stage.requestFullscreen().catch(() => undefined);
    } else {
      video?.webkitEnterFullscreen?.();
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pointer activity only reveals the controls; every control is a real button.
    <div
      className={cx(styles["pcRoot"], !shown && styles["pcHidden"])}
      onPointerMove={wake}
      onPointerDown={wake}
      onFocus={wake}
      onKeyDown={wake}
    >
      {mutedByPolicy && (
        <button type="button" className={styles["pcTapForSound"]} onClick={props.onUnmutePolicy}>
          <Icon name="volume" size={20} /> Tap for sound
        </button>
      )}
      {!disabled && (
        <IconButton
          icon={paused ? "play" : "pause"}
          label={paused ? "Play" : "Pause"}
          size="lg"
          className={styles["pcCentre"]}
          onClick={props.onTogglePause}
        />
      )}
      <div className={styles["pcBar"]}>
        <IconButton
          icon="undo"
          label="Back 10 s"
          className={styles["pcControl"]}
          disabled={disabled}
          onClick={() => props.onStep(-STEP_MS)}
        />
        <IconButton
          icon="skip"
          label="Forward 10 s"
          className={styles["pcControl"]}
          disabled={disabled}
          onClick={() => props.onStep(STEP_MS)}
        />
        <span className={cx(styles["pcClock"], "num")}>
          {props.wallMs === null ? "--:--:--" : formatClock(props.wallMs)}
          {props.loading && " …"}
        </span>
        <span className={styles["pcSpacer"]} />
        <IconButton
          icon={muted ? "volume-off" : "volume"}
          label={muted ? "Unmute" : "Mute"}
          className={styles["pcControl"]}
          onClick={() => props.onMutedChange(!muted)}
        />
        <input
          type="range"
          className={styles["pcVolume"]}
          aria-label="Volume"
          min={0}
          max={1}
          step={0.05}
          value={muted ? 0 : props.volume}
          onChange={(e) => {
            const v = Number(e.target.value);
            props.onVolumeChange(v);
            if (v > 0 && muted) props.onMutedChange(false);
          }}
        />
        {props.onRateChange && (
          <select
            className={styles["pcSpeed"]}
            aria-label="Playback speed"
            value={props.rate}
            onChange={(e) => props.onRateChange?.(Number(e.target.value))}
          >
            {props.rates.map((r) => (
              <option key={r} value={r}>
                {r}x
              </option>
            ))}
          </select>
        )}
        {canFullscreen && (
          <IconButton
            icon="fullscreen"
            label="Full screen"
            className={styles["pcControl"]}
            onClick={fullscreen}
          />
        )}
      </div>
    </div>
  );
}
