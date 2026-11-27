// Pure parsing of ffmpeg `-progress pipe:1` output and session health classification.

export interface ProgressBlock {
  frame: number | null;
  out_time_us: number | null;
  fps: number | null;
  speed: number | null;
  /** "continue" or "end". */
  progress: string;
}

/**
 * Incremental parser: feed chunks of stdout, get back the blocks completed so far.
 * A block is a run of key=value lines ending with progress=continue|end.
 */
export class ProgressParser {
  private buffer = "";
  private current = new Map<string, string>();

  push(chunk: string): ProgressBlock[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    const blocks: ProgressBlock[] = [];
    for (const raw of lines) {
      const line = raw.trim();
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq);
      const value = line.slice(eq + 1).trim();
      if (key !== "progress") {
        this.current.set(key, value);
        continue;
      }
      const n = (k: string) => {
        const v = this.current.get(k);
        if (v === undefined || v === "N/A") return null;
        const parsed = Number.parseFloat(v);
        return Number.isFinite(parsed) ? parsed : null;
      };
      blocks.push({
        frame: n("frame"),
        out_time_us: n("out_time_us") ?? n("out_time_ms"),
        fps: n("fps"),
        speed: n("speed"),
        progress: value,
      });
      this.current = new Map();
    }
    return blocks;
  }
}

export type SessionState = "ok" | "stalled" | "refused" | "exited" | "connecting";

export interface SessionObservation {
  /** Process exit code, null while it runs. */
  exitCode: number | null;
  /** Frames counted by the latest progress block (null before any block arrived). */
  frames: number | null;
  /** Milliseconds since the frame counter last increased (or since start if it never did). */
  msSinceAdvance: number;
  /** Milliseconds since the session was started. */
  msSinceStart: number;
  /** Redacted stderr seen so far. */
  stderr: string;
}

const REFUSAL =
  /(\b4\d\d\b|\b503\b|Service Unavailable|Connection refused|refused|Too many|not enough|session)/i;

/**
 * Classify a reader session. stallMs: frames must advance at least this often; connectMs: time
 * allowed for the first frame.
 */
export function classifySession(
  o: SessionObservation,
  stallMs: number,
  connectMs: number,
): SessionState {
  if (o.exitCode !== null) {
    if (o.frames === null || o.frames === 0) return REFUSAL.test(o.stderr) ? "refused" : "exited";
    return "exited";
  }
  if (o.frames === null || o.frames === 0) {
    return o.msSinceStart > connectMs ? "stalled" : "connecting";
  }
  return o.msSinceAdvance > stallMs ? "stalled" : "ok";
}
