// <dd-live>: the app's subclass of go2rtc's VideoRTC player. It talks go2rtc's /api/ws protocol
// through the server's authenticated proxy (never to go2rtc directly), never asks a STUN server,
// reports its state as a "dd-status" event and manages page visibility itself so that removing
// the element releases its listener.
import { VideoRTC, type VideoRtcMessage } from "../../vendor/go2rtc/video-rtc.js";
import { BUSY_RETRY_MS, busyFromClose, probeBusy } from "./busy.js";

export type LiveStatus =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "playing"; via: "webrtc" | "mse" }
  | { state: "talking" }
  /** The camera's session budget is taken by talk-back (or the recorder on sub); retrying. */
  | { state: "busy"; message: string }
  | { state: "error"; message: string };

export const LIVE_STATUS_EVENT = "dd-status";

export class DdLive extends VideoRTC {
  #status: LiveStatus = { state: "idle" };
  /** The socket the vendored onclose last handled (it clears this.ws before our listener runs). */
  #closedWs: WebSocket | null = null;
  #onVisibility = (): void => {
    if (document.hidden) this.disconnectedCallback();
    else if (this.isConnected) this.connectedCallback();
  };

  constructor() {
    super();
    // Privacy: the vendored file already has no STUN servers; keep it that way here too.
    this.pcConfig = { ...this.pcConfig, iceServers: [] };
    // Hidden tab: handled below with a removable listener (frees the camera session).
    this.visibilityCheck = false;
  }

  get status(): LiveStatus {
    return this.#status;
  }

  #setStatus(status: LiveStatus): void {
    this.#status = status;
    this.dispatchEvent(new CustomEvent<LiveStatus>(LIVE_STATUS_EVENT, { detail: status }));
  }

  override connectedCallback(): void {
    super.connectedCallback();
    document.addEventListener("visibilitychange", this.#onVisibility);
  }

  override oninit(): void {
    super.oninit();
    if (this.video) this.video.controls = false;
  }

  override onconnect(): boolean {
    const started = super.onconnect();
    const ws = this.ws;
    if (!started || !ws) return started;
    if (this.#status.state !== "busy") this.#setStatus({ state: "loading" });
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
    });
    // Runs after the vendored close listener, which has already scheduled a reconnect.
    ws.addEventListener("close", (ev) => {
      if (this.#closedWs !== ws) return;
      this.#closedWs = null;
      const busy = busyFromClose(ev.code, ev.reason);
      if (busy) this.#busy(busy);
      else if (!opened) {
        // A refused upgrade (409 camera_busy) looks like any other failure: ask why.
        const url = this.wsURL;
        void probeBusy(url).then((reason) => {
          if (this.wsURL !== url || !this.reconnectTID) return;
          if (reason) this.#busy(reason);
          else this.#notBusy();
        });
      } else this.#notBusy();
    });
    return started;
  }

  /** Show the busy state and retry after BUSY_RETRY_MS instead of the vendored delay. */
  #busy(message: string): void {
    if (!this.reconnectTID) return; // destroyed, or not reconnecting
    clearTimeout(this.reconnectTID);
    this.reconnectTID = setTimeout(() => {
      this.reconnectTID = 0;
      this.onconnect();
    }, BUSY_RETRY_MS);
    this.#setStatus({ state: "busy", message });
  }

  /** A retry that failed for another reason: back to the plain reconnecting state. */
  #notBusy(): void {
    if (this.#status.state === "busy") this.#setStatus({ state: "loading" });
  }

  override onopen(): string[] {
    const modes = super.onopen();
    if (this.onmessage) {
      this.onmessage["dd"] = (msg: VideoRtcMessage) => {
        if (msg.type === "mse") this.#setStatus({ state: "playing", via: "mse" });
        else if (msg.type === "error" && this.#status.state === "loading") {
          this.#setStatus({ state: "error", message: msg.value ?? "stream error" });
        }
      };
    }
    return modes;
  }

  override onwebrtc(): void {
    super.onwebrtc();
    const pc = this.pc;
    if (!pc || !this.media.includes("microphone")) return;
    // Talk sessions receive nothing, so onpcvideo never runs: report the connection instead.
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "connected") this.#setStatus({ state: "talking" });
    });
  }

  override onpcvideo(video2: HTMLVideoElement): void {
    super.onpcvideo(video2);
    if (this.pcState === WebSocket.OPEN) this.#setStatus({ state: "playing", via: "webrtc" });
  }

  override onclose(): boolean {
    const ws = this.ws;
    const reconnecting = super.onclose();
    if (reconnecting) this.#closedWs = ws;
    if (reconnecting && this.pcState !== WebSocket.OPEN && this.#status.state !== "busy") {
      this.#setStatus({ state: "loading" });
    }
    return reconnecting;
  }

  /** Stop at once (no 5 s grace period) and remove the element. */
  destroy(): void {
    document.removeEventListener("visibilitychange", this.#onVisibility);
    if (this.disconnectTID) clearTimeout(this.disconnectTID);
    if (this.reconnectTID) clearTimeout(this.reconnectTID);
    this.disconnectTID = 0;
    this.reconnectTID = 0;
    if (this.video) this.ondisconnect();
    this.background = true; // disconnectedCallback becomes a no-op
    this.remove();
    this.#setStatus({ state: "idle" });
  }
}

export const DD_LIVE_TAG = "dd-live";

export function defineDdLive(): void {
  if (!customElements.get(DD_LIVE_TAG)) customElements.define(DD_LIVE_TAG, DdLive);
}

export function createDdLive(): DdLive {
  defineDdLive();
  return document.createElement(DD_LIVE_TAG) as DdLive;
}
