// Camera session budget, as seen by the browser. While a camera has a talk session open (or the
// recorder is on the sub stream), the server refuses new live/talk sockets with 409 camera_busy
// before the upgrade, or closes an opened one with CLOSE_TALKBACK / CLOSE_TALK_BUSY. A browser
// cannot read the status of a refused upgrade, so a socket that closes before opening is
// re-asked with a plain GET to the same path: the guard answers it the same way (404 otherwise).

/** Live sub viewer closed because talkback needs the camera session (server live/index.ts). */
export const CLOSE_TALKBACK = 4001;
/** Talk socket closed because the camera is busy (server talkback/index.ts). */
export const CLOSE_TALK_BUSY = 4409;
/** Wait this long before asking a busy camera again. */
export const BUSY_RETRY_MS = 5000;

const BUSY_ERROR_CODES = new Set(["camera_busy", "talk_busy"]);

/** The busy reason of a socket close code, or null when the close means something else. */
export function busyFromClose(code: number, reason: string): string | null {
  if (code !== CLOSE_TALKBACK && code !== CLOSE_TALK_BUSY) return null;
  return reason || "camera busy with talkback";
}

/** http(s) URL of the same path as a ws(s) URL. */
export function probeUrl(wsUrl: string): string {
  const url = new URL(wsUrl, typeof location === "undefined" ? undefined : location.href);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  return url.toString();
}

/** Asks the server why a socket was refused: the busy message, or null when it is not busy. */
export async function probeBusy(
  wsUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const res = await fetchImpl(probeUrl(wsUrl), {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (res.status !== 409) return null;
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: unknown; message?: unknown };
    } | null;
    const code = body?.error?.code;
    if (typeof code !== "string" || !BUSY_ERROR_CODES.has(code)) return null;
    const message = body?.error?.message;
    return typeof message === "string" && message ? message : "camera busy";
  } catch {
    return null;
  }
}

export interface PosterLoader {
  /** Stops retrying and revokes the object URL it made. */
  cancel(): void;
}

/**
 * Loads a snapshot for a video poster. While the camera is busy (409, no cached frame) it calls
 * onBusy(true) and asks again every BUSY_RETRY_MS; other failures leave the tile without one.
 */
export function loadPoster(
  url: string,
  onPoster: (objectUrl: string) => void,
  onBusy: (busy: boolean) => void,
  fetchImpl: typeof fetch = fetch,
): PosterLoader {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let objectUrl: string | null = null;
  const attempt = async (): Promise<void> => {
    timer = null;
    try {
      const res = await fetchImpl(url, { credentials: "same-origin" });
      if (cancelled) return;
      if (res.status === 409) {
        onBusy(true);
        timer = setTimeout(() => void attempt(), BUSY_RETRY_MS);
        return;
      }
      onBusy(false);
      if (!res.ok) return;
      const blob = await res.blob();
      if (cancelled) return;
      objectUrl = URL.createObjectURL(blob);
      onPoster(objectUrl);
    } catch {
      // No poster; the live stream reports its own errors.
    }
  };
  void attempt();
  return {
    cancel() {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    },
  };
}
