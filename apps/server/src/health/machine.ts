// Debounced camera state machine (design-2), pure: the caller feeds one observation per poll
// with its own clock.
//
// - unknown -> online on the first healthy observation;
// - -> offline once nothing healthy was seen for offlineAfterMs (counted from the last healthy
//   observation, or from the start for a camera that never came up); sinceMs is that moment;
// - offline -> online after onlineAfterMs of uninterrupted healthy observations; sinceMs is
//   when that streak began;
// - an offline alert fires once the camera has been offline for notifyAfterMs and is still
//   down (flap suppression); a recovery event follows the next return to online, and only
//   then.
import type { CameraState } from "@doggodash/shared";

export interface HealthTimings {
  offlineAfterMs: number;
  onlineAfterMs: number;
  notifyAfterMs: number;
}

export type MachineEvent =
  | { type: "state"; state: CameraState; sinceMs: number }
  | { type: "offline_alert"; sinceMs: number; downMs: number }
  | { type: "recovered"; offlineSinceMs: number; downMs: number };

export class CameraHealthMachine {
  readonly #timings: HealthTimings;
  #state: CameraState = "unknown";
  #sinceMs: number;
  #startMs: number;
  #lastHealthyMs: number | null = null;
  #healthySinceMs: number | null = null;
  #offlineEnteredMs: number | null = null;
  #alerted = false;

  constructor(timings: HealthTimings, startMs: number) {
    this.#timings = timings;
    this.#sinceMs = startMs;
    this.#startMs = startMs;
  }

  get state(): CameraState {
    return this.#state;
  }

  get sinceMs(): number {
    return this.#sinceMs;
  }

  /** Feed one observation: was the camera delivering video (bytes or segments) just now? */
  observe(nowMs: number, healthy: boolean): MachineEvent[] {
    const events: MachineEvent[] = [];
    const { offlineAfterMs, onlineAfterMs, notifyAfterMs } = this.#timings;
    if (healthy) {
      this.#lastHealthyMs = nowMs;
      this.#healthySinceMs ??= nowMs;
      if (this.#state === "unknown") {
        this.#set("online", nowMs, events);
      } else if (this.#state === "offline" && nowMs - this.#healthySinceMs >= onlineAfterMs) {
        const offlineSinceMs = this.#sinceMs;
        const back = this.#healthySinceMs;
        this.#set("online", back, events);
        this.#offlineEnteredMs = null;
        if (this.#alerted) {
          this.#alerted = false;
          events.push({ type: "recovered", offlineSinceMs, downMs: back - offlineSinceMs });
        }
      }
      return events;
    }

    this.#healthySinceMs = null;
    const reference = this.#lastHealthyMs ?? this.#startMs;
    if (this.#state !== "offline" && nowMs - reference >= offlineAfterMs) {
      this.#set("offline", reference, events);
      this.#offlineEnteredMs = nowMs;
    }
    if (
      this.#state === "offline" &&
      !this.#alerted &&
      this.#offlineEnteredMs !== null &&
      nowMs - this.#offlineEnteredMs >= notifyAfterMs
    ) {
      this.#alerted = true;
      events.push({ type: "offline_alert", sinceMs: this.#sinceMs, downMs: nowMs - this.#sinceMs });
    }
    return events;
  }

  /** Back to unknown (camera disabled): no alert or recovery message is pending afterwards. */
  reset(nowMs: number): MachineEvent[] {
    const events: MachineEvent[] = [];
    this.#startMs = nowMs;
    this.#lastHealthyMs = null;
    this.#healthySinceMs = null;
    this.#offlineEnteredMs = null;
    this.#alerted = false;
    if (this.#state !== "unknown") this.#set("unknown", nowMs, events);
    return events;
  }

  #set(state: CameraState, sinceMs: number, events: MachineEvent[]): void {
    this.#state = state;
    this.#sinceMs = sinceMs;
    events.push({ type: "state", state, sinceMs });
  }
}
