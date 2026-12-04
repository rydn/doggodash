/** One line of ffmpeg's segment list (csv type): written when a segment is closed. */
export interface SegmentListEntry {
  /** Basename only (ffmpeg writes av_basename of the segment file). */
  file: string;
  /** Seconds since the start of the ffmpeg run. */
  startS: number;
  endS: number;
}

/**
 * Parse "<file>,<start>,<end>". ffmpeg quotes the file name (doubling inner quotes) when it
 * contains a comma, quote or newline. Anything else (blank lines, stray output) gives null.
 */
export function parseSegmentListLine(raw: string): SegmentListEntry | null {
  const line = raw.replace(/\r$/, "");
  let file: string;
  let rest: string;
  if (line.startsWith('"')) {
    let i = 1;
    let out = "";
    for (;;) {
      if (i >= line.length) return null;
      const ch = line[i];
      if (ch === '"') {
        if (line[i + 1] === '"') {
          out += '"';
          i += 2;
          continue;
        }
        break;
      }
      out += ch;
      i += 1;
    }
    file = out;
    rest = line.slice(i + 1);
    if (!rest.startsWith(",")) return null;
    rest = rest.slice(1);
  } else {
    const comma = line.indexOf(",");
    if (comma <= 0) return null;
    file = line.slice(0, comma);
    rest = line.slice(comma + 1);
  }
  const parts = rest.split(",");
  if (parts.length !== 2 || file === "") return null;
  const startS = Number(parts[0]);
  const endS = Number(parts[1]);
  if (parts[0] === "" || parts[1] === "" || !Number.isFinite(startS) || !Number.isFinite(endS)) {
    return null;
  }
  return { file, startS, endS };
}
