import { describe, expect, it } from "vitest";
import { BoundedLines } from "./boundedLines.js";

const encode = (text: string) => new TextEncoder().encode(text);

function run(
  max: number,
  chunks: Uint8Array[],
): { lines: string[]; oversized: number; bad: number; peak: number } {
  const out = { lines: [] as string[], oversized: 0, bad: 0, peak: 0 };
  const reader = new BoundedLines(max, {
    line: (text) => out.lines.push(text),
    oversized: () => (out.oversized += 1),
    bad: () => (out.bad += 1),
  });
  for (const chunk of chunks) {
    reader.push(chunk);
    out.peak = Math.max(out.peak, reader.bufferedBytes);
  }
  reader.end();
  return out;
}

// Every way to cut `bytes` into two chunks, plus one byte at a time.
function splits(bytes: Uint8Array): Uint8Array[][] {
  const result: Uint8Array[][] = [[bytes]];
  for (let at = 1; at < bytes.length; at += 1)
    result.push([bytes.subarray(0, at), bytes.subarray(at)]);
  result.push(Array.from(bytes, (byte) => Uint8Array.of(byte)));
  return result;
}

describe("BoundedLines", () => {
  it("returns the same lines however the bytes are cut into chunks", () => {
    const input = encode('{"a":1}\n{"b":2}\n\n{"c":3}');
    for (const chunks of splits(input))
      expect(run(100, chunks).lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("treats CRLF as one terminator, wherever the CR and LF land", () => {
    const input = encode('{"a":1}\r\n{"b":2}\r\n');
    for (const chunks of splits(input))
      expect(run(100, chunks).lines).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("keeps a CR that is not before a LF, and ignores empty and CR-only lines", () => {
    expect(run(100, [encode("a\rb\n\r\n\n")]).lines).toEqual(["a\rb"]);
  });

  it("does not cut a multi-byte UTF-8 character at a chunk boundary", () => {
    const input = encode('{"t":"한글 😀 é"}\n');
    for (const chunks of splits(input))
      expect(run(100, chunks)).toMatchObject({
        lines: ['{"t":"한글 😀 é"}'],
        bad: 0,
      });
  });

  it("reports invalid UTF-8 as bad, not as a line with replacement characters", () => {
    const result = run(100, [
      Uint8Array.of(0x7b, 0xff, 0x7d, 0x0a),
      encode("ok\n"),
    ]);
    expect(result).toMatchObject({ lines: ["ok"], bad: 1 });
  });

  it("emits a final line that has no newline, and nothing for an empty input", () => {
    expect(run(100, [encode("a\nb")]).lines).toEqual(["a", "b"]);
    expect(run(100, []).lines).toEqual([]);
    expect(run(100, [encode("\n")]).lines).toEqual([]);
  });

  it("accepts a line of exactly the limit, with or without CR", () => {
    const exact = "x".repeat(10);
    for (const chunks of splits(encode(`${exact}\n${exact}\r\n${exact}`)))
      expect(run(10, chunks)).toMatchObject({
        lines: [exact, exact, exact],
        oversized: 0,
      });
  });

  it("drops a line one byte over the limit, once, and keeps the neighbours", () => {
    const over = "x".repeat(11);
    for (const chunks of splits(encode(`a\n${over}\nb\n${over}\r\nc`)))
      expect(run(10, chunks)).toMatchObject({
        lines: ["a", "b", "c"],
        oversized: 2,
      });
  });

  it("an oversized line at EOF without a newline is reported once", () => {
    expect(run(10, [encode("a\n" + "x".repeat(50))])).toMatchObject({
      lines: ["a"],
      oversized: 1,
    });
  });

  it("never holds more than the limit, even for a huge input without any newline", () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x78);
    const chunks = Array.from({ length: 800 }, () => chunk); // 50 MiB, no newline
    const result = run(1024, [...chunks, encode("\n"), encode("tail\n")]);
    expect(result.peak).toBeLessThanOrEqual(1024 + 1);
    expect(result).toMatchObject({ lines: ["tail"], oversized: 1 });
  });

  it("recovers after an oversized line that ends mid-chunk", () => {
    const result = run(4, [
      encode("xxxxxxxx"),
      encode("xx\nok\nxxxxxxxxx\nok2\n"),
    ]);
    expect(result).toMatchObject({ lines: ["ok", "ok2"], oversized: 2 });
  });
});
