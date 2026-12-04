/** Longest line kept; longer output is split (ffmpeg can print huge lines on bad input). */
export const MAX_LINE_LENGTH = 8192;

/** Splits a text stream into lines (\n or \r\n; a lone \r, as ffmpeg's progress uses, too). */
export class LineSplitter {
  #buffer = "";

  /** Add a chunk; returns the complete lines it finished. */
  push(chunk: string): string[] {
    this.#buffer += chunk;
    const parts = this.#buffer.split(/\r\n|\n|\r/);
    this.#buffer = parts.pop() ?? "";
    const lines: string[] = [];
    for (const part of parts) lines.push(...chop(part));
    while (this.#buffer.length > MAX_LINE_LENGTH) {
      lines.push(this.#buffer.slice(0, MAX_LINE_LENGTH));
      this.#buffer = this.#buffer.slice(MAX_LINE_LENGTH);
    }
    return lines.filter((l) => l.length > 0);
  }

  /** The unterminated rest, at end of stream. */
  flush(): string[] {
    const rest = this.#buffer;
    this.#buffer = "";
    return rest.length > 0 ? chop(rest) : [];
  }
}

function chop(line: string): string[] {
  if (line.length <= MAX_LINE_LENGTH) return [line];
  const out: string[] = [];
  for (let i = 0; i < line.length; i += MAX_LINE_LENGTH)
    out.push(line.slice(i, i + MAX_LINE_LENGTH));
  return out;
}

/** Fixed-size buffer of the most recent lines. */
export class RingBuffer<T> {
  readonly #size: number;
  #items: T[] = [];

  constructor(size: number) {
    this.#size = size;
  }

  push(item: T): void {
    this.#items.push(item);
    if (this.#items.length > this.#size) this.#items.splice(0, this.#items.length - this.#size);
  }

  toArray(): T[] {
    return [...this.#items];
  }
}
