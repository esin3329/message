import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The operations tool as an operator runs it: a process that reads a log on stdin.
const tool = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "tools/web-vitals-p75.ts",
);

function runTool(
  input: string | Uint8Array,
  args: string[] = [],
): Promise<{ code: number | null; out: string; err: string }> {
  const {
    promise,
    resolve: resolveRun,
    reject,
  } = Promise.withResolvers<{
    code: number | null;
    out: string;
    err: string;
  }>();
  const child = spawn(
    process.execPath,
    ["--import", "tsx/esm", tool, ...args],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.on("error", reject);
  child.on("close", (code) => resolveRun({ code, out, err }));
  child.stdin.end(input);
  return promise;
}

function snapshot(run: string, seq: number, count: number): string {
  const within = Math.floor(count * 0.8);
  return JSON.stringify({
    event: "metrics",
    run,
    runStartedAt: 1000,
    seq,
    histograms: {
      "web_vitals.lcp{page=room}": {
        count,
        buckets: { "2500": within, "4000": count, "+Inf": count },
      },
    },
  });
}

const clean = [1, 2, 3].map((seq) => snapshot("run-a", seq, seq * 100));

describe("web-vitals-p75 tool", () => {
  it("a clean single-run log: rating, summary, exit 0", async () => {
    const { code, out } = await runTool(clean.join("\n") + "\n");
    expect(code).toBe(0);
    expect(out).toContain("# snapshots=3 gaps=0");
    expect(out).toContain("# complete=true");
    expect(out).toMatch(/web_vitals\.lcp\tsamples=200\t/);
  });

  it("CRLF logs and a final line without newline give the same result", async () => {
    const { code, out } = await runTool(clean.join("\r\n"));
    expect(code).toBe(0);
    expect(out).toMatch(/samples=200/);
  });

  it("ordinary JSON log lines between snapshots are not losses", async () => {
    const mixed = [
      clean[0],
      JSON.stringify({ event: "http.request", status: 200 }),
      clean[1],
      clean[2],
    ].join("\n");
    const { code, out } = await runTool(mixed);
    expect(code).toBe(0);
    expect(out).toContain("ignored=1");
    expect(out).toContain("# complete=true");
  });

  it("a group without its rating thresholds is excluded explicitly, the others are rated, exit 3", async () => {
    // Valid cumulative histograms whose bounds lack a threshold: lcp (150 samples, no 4000),
    // cls (3 samples, no 0.25). inp has both of its thresholds. ack is another kind of metric.
    const grow = (
      seq: number,
      scale: number,
      lcpBounds: number[],
      clsBounds: number[],
    ) => {
      const series = (bounds: number[], count: number) => ({
        count,
        buckets: {
          ...Object.fromEntries(bounds.map((bound) => [String(bound), count])),
          "+Inf": count,
        },
      });
      return JSON.stringify({
        event: "metrics",
        run: "r",
        runStartedAt: 1,
        seq,
        histograms: {
          "web_vitals.lcp{page=room}": series(lcpBounds, 100 * scale),
          "web_vitals.cls{page=room}": series(clsBounds, scale),
          "web_vitals.inp{page=room,target=button}": series(
            [200, 500],
            100 * scale,
          ),
          "client.send_ack_rtt{outcome=ok}": series([100, 200], 100 * scale),
        },
      });
    };
    const input = [
      grow(1, 1, [500, 2500, 6000], [0.1, 0.5]),
      grow(2, 2, [500, 2500, 6000], [0.1, 0.5]),
      grow(3, 3, [500, 2500, 6000], [0.1, 0.5]),
    ].join("\n");
    for (const args of [[], ["--series"]]) {
      const { code, out, err } = await runTool(input, args);
      expect(err).toBe("");
      expect(code).toBe(3);
      expect(out).toMatch(
        /web_vitals\.lcp(\{page=room\})?\texcluded=missing_threshold/,
      );
      expect(out).toMatch(
        /web_vitals\.cls(\{page=room\})?\texcluded=missing_threshold/,
      );
      expect(out).toMatch(
        /web_vitals\.inp[^\n]*\tsamples=200\t[^\n]*rating=good/,
      );
      expect(out).toMatch(
        /client\.send_ack_rtt[^\n]*\tsamples=200\t[^\n]*rating=n\/a/,
      );
      expect(out).toContain("# complete=false incomplete=excluded");
      // The summary and the verdict come out after the check, in this order.
      expect(out.indexOf("# complete=false")).toBeLessThan(
        out.indexOf("web_vitals.lcp"),
      );
    }
  });

  it("a second run is refused with exit 2 and no distribution", async () => {
    const { code, out, err } = await runTool(
      [clean[0], snapshot("run-b", 1, 50)].join("\n"),
    );
    expect(code).toBe(2);
    expect(err).toContain("second_run");
    expect(out).not.toContain("web_vitals.lcp");
  });

  it("unparsable, oversized and gapped input gives a result marked incomplete, exit 3", async () => {
    const hugeLine = "x".repeat(2 * 1024 * 1024);
    const input = [
      clean[0],
      '{"event":"metrics","run":"run-a","seq":',
      hugeLine,
      snapshot("run-a", 5, 500),
    ].join("\n");
    const { code, out } = await runTool(input);
    expect(code).toBe(3);
    expect(out).toContain("oversized=1");
    expect(out).toContain("unparsable=1");
    expect(out).toContain("gaps=3");
    expect(out).toMatch(/# complete=false incomplete=.*oversized/);
    expect(out).toMatch(/web_vitals\.lcp\tsamples=400\t.*\tincomplete/);
  });

  it("a newline-free input far above the line limit does not blow up and is reported", async () => {
    const input = Buffer.concat([
      Buffer.from(clean[0] + "\n"),
      Buffer.alloc(32 * 1024 * 1024, 0x78),
    ]);
    const { code, out } = await runTool(input);
    // One usable snapshot is only a baseline, so there is no distribution; the oversized tail is counted.
    expect(code).toBe(3);
    expect(out).toContain("oversized=1");
  }, 60_000);

  it("an input without any metrics snapshot is refused (exit 2)", async () => {
    const { code, err } = await runTool('{"event":"http.request"}\n');
    expect(code).toBe(2);
    expect(err).toContain("no usable metrics snapshot");
  });

  it("an excluded group (impossible difference) gives exit 3", async () => {
    const line = (seq: number, le: number) =>
      JSON.stringify({
        event: "metrics",
        run: "r",
        runStartedAt: 1,
        seq,
        histograms: {
          "web_vitals.lcp{page=room}": {
            count: 100,
            buckets: { "2500": le, "4000": 100, "+Inf": 100 },
          },
        },
      });
    const { code, out } = await runTool([line(1, 0), line(2, 10)].join("\n"));
    expect(code).toBe(3);
    expect(out).toContain("excluded=invalid_delta");
  });
});
