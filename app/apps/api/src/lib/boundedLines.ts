// E3: splits a byte stream into lines without ever holding more than `maxLineBytes` of one line.
// `readline` buffers a whole line before it hands it over, so a newline-free input as large as
// the input itself would be held in memory and only measured afterwards. This reader decides
// per byte: once a line exceeds the limit its bytes are dropped as they arrive, up to and
// including the next newline, and the line is reported once as oversized.
//
// - Lines end at LF (0x0A); one CR (0x0D) directly before it is part of the terminator (CRLF).
//   The limit applies to the line content without its terminator.
// - Splitting is on bytes, so a multi-byte UTF-8 character cut by a chunk boundary is never
//   split: bytes are joined before they are decoded. Invalid UTF-8 is reported as `bad` (not
//   replaced with U+FFFD), because a damaged line must not be parsed as if it were intact.
// - An empty line is not a line. A final line without a newline is a line at `end()`.
// - Memory is bounded by `maxLineBytes` plus the chunk being processed.

export type LineEvents = {
  line(text: string): void;
  oversized(): void;
  bad(): void;
};

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class BoundedLines {
  private parts: Uint8Array[] = [];
  private size = 0;
  private skipping = false;

  constructor(
    private readonly maxLineBytes: number,
    private readonly events: LineEvents,
  ) {}

  // Bytes of the current line held right now (never above maxLineBytes + 1).
  get bufferedBytes(): number {
    return this.size;
  }

  push(chunk: Uint8Array): void {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      this.append(chunk.subarray(start, end));
      if (newline === -1) return;
      this.finish();
      start = newline + 1;
    }
  }

  // Call once at the end of the input.
  end(): void {
    this.finish();
  }

  private append(segment: Uint8Array): void {
    if (this.skipping || segment.length === 0) return;
    if (this.size + segment.length > this.maxLineBytes + 1) {
      // One byte of slack: a CR that precedes the LF is not content. Anything beyond that is
      // over the limit for certain.
      this.parts = [];
      this.size = 0;
      this.skipping = true;
      this.events.oversized();
      return;
    }
    this.parts.push(segment);
    this.size += segment.length;
  }

  private finish(): void {
    const parts = this.parts;
    const skipped = this.skipping;
    this.parts = [];
    this.size = 0;
    this.skipping = false;
    if (skipped || parts.length === 0) return;
    const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    const length =
      bytes[bytes.length - 1] === 0x0d ? bytes.length - 1 : bytes.length;
    if (length === 0) return;
    if (length > this.maxLineBytes) {
      this.events.oversized();
      return;
    }
    let text: string;
    try {
      text = decoder.decode(bytes.subarray(0, length));
    } catch {
      this.events.bad();
      return;
    }
    this.events.line(text);
  }
}
