import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import app from "./app.js";
import { logger, setLogSink } from "./lib/logger.js";
import { metrics } from "./lib/metrics.js";
import { maxBodyBytes } from "./lib/webVitals.js";
import {
  createWebVitalsRoute,
  type WebVitalsOptions,
} from "./routes/web-vitals.js";

const origin = "http://localhost:5173";
const batch = {
  v: 1,
  samples: [
    { metric: "lcp", value: 1800, page: "room" },
    { metric: "ack_rtt", value: 64, outcome: "ok" },
  ],
};

function build(options: Partial<WebVitalsOptions> = {}) {
  const route = createWebVitalsRoute({
    enabled: true,
    maxBatchesPerMinute: 1000,
    allowedOrigins: [origin],
    ...options,
  });
  return new Hono().route("/api/web-vitals", route);
}

function post(
  target: { request: Hono["request"] },
  body: BodyInit | null,
  init: { headers?: Record<string, string>; address?: string } = {},
) {
  const headers = new Headers({
    "Content-Type": "text/plain;charset=UTF-8",
    Origin: origin,
    ...init.headers,
  });
  return target.request(
    "/api/web-vitals",
    { method: "POST", headers, body },
    init.address
      ? { incoming: { socket: { remoteAddress: init.address } } }
      : undefined,
  );
}

let lines: string[] = [];
let previousLevel: string;
beforeEach(() => {
  metrics.reset();
  lines = [];
  previousLevel = logger.level;
  logger.level = "debug";
  setLogSink((line) => lines.push(line));
});
afterEach(() => {
  logger.level = previousLevel;
  setLogSink(undefined);
  metrics.reset();
});

const counted = (result: string) =>
  metrics.snapshot().counters[`web_vitals.batches{result=${result}}`];

describe("E3: POST /api/web-vitals is off unless an operator enables it", () => {
  it("the application default (WEB_VITALS_ENABLED unset) answers 404 and records nothing", async () => {
    const response = await post(app, JSON.stringify(batch));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "요청한 경로를 찾을 수 없습니다",
      },
    });
    const snapshot = metrics.snapshot();
    // The access log's own http.request_duration is not an intake metric.
    const names = [
      ...Object.keys(snapshot.histograms),
      ...Object.keys(snapshot.counters),
    ].filter((name) => /^(web_vitals|client)\./.test(name));
    expect(names).toEqual([]);
  });

  it("a disabled route does not even read the body", async () => {
    const response = await post(build({ enabled: false }), "{not json", {
      headers: { "Content-Type": "image/png", Origin: "https://evil.example" },
    });
    expect(response.status).toBe(404);
    expect(metrics.snapshot().counters).toEqual({});
  });
});

describe("E3: accepted batches", () => {
  it("returns 204 and adds the samples to the histograms, as text/plain or JSON", async () => {
    const target = build();
    for (const type of ["text/plain;charset=UTF-8", "application/json"]) {
      const response = await post(target, JSON.stringify(batch), {
        headers: { "Content-Type": type },
      });
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    }
    const { histograms } = metrics.snapshot();
    expect(histograms["web_vitals.lcp{page=room}"]!.count).toBe(2);
    expect(histograms["client.send_ack_rtt{outcome=ok}"]!.count).toBe(2);
    expect(counted("accepted")).toBe(2);
  });

  it("accepts a same-origin request that has no Origin header but Sec-Fetch-Site: same-origin", async () => {
    const target = build();
    const headers = new Headers({
      "Content-Type": "text/plain",
      "Sec-Fetch-Site": "same-origin",
    });
    const response = await target.request("/api/web-vitals", {
      method: "POST",
      headers,
      body: JSON.stringify(batch),
    });
    expect(response.status).toBe(204);
  });

  it("neither reads nor sets credentials and writes nothing to the log", async () => {
    const response = await post(build(), JSON.stringify(batch), {
      headers: {
        Cookie: "refresh=secret-cookie",
        Authorization: "Bearer secret-token",
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBeNull();
    const output = lines.join("");
    for (const secret of ["secret-cookie", "secret-token", "1800", "room"])
      expect(output).not.toContain(secret);
  });
});

describe("E3: rejected batches are bounded and counted, never echoed", () => {
  it("rejects an origin that is not configured, and a missing one", async () => {
    const target = build();
    expect(
      (
        await post(target, JSON.stringify(batch), {
          headers: { Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    const noOrigin = await target.request("/api/web-vitals", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(batch),
    });
    expect(noOrigin.status).toBe(403);
    expect(counted("origin_rejected")).toBe(2);
    expect(metrics.snapshot().histograms).toEqual({});
  });

  it("rejects other media types with 415", async () => {
    const response = await post(build(), JSON.stringify(batch), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(response.status).toBe(415);
    expect(counted("unsupported_media")).toBe(1);
  });

  it("rejects a body above the size cap with 413 before parsing it", async () => {
    const big = JSON.stringify({ ...batch, pad: "x".repeat(maxBodyBytes) });
    const response = await post(build(), big);
    expect(response.status).toBe(413);
    expect(counted("too_large")).toBe(1);
    expect(metrics.snapshot().histograms).toEqual({});
  });

  it("rejects malformed JSON and unknown fields with 400 and records none of the batch", async () => {
    const target = build();
    expect((await post(target, "{broken")).status).toBe(400);
    const withExtras = {
      v: 1,
      samples: [
        { metric: "lcp", value: 1800, page: "room" },
        {
          metric: "inp",
          value: 100,
          page: "room",
          target: "text_input",
          inputDelay: 1,
          processing: 1,
          presentation: 1,
          selector: "#root > textarea",
          url: "https://app.example/rooms/abc",
          userId: "u1",
        },
      ],
    };
    const response = await post(target, JSON.stringify(withExtras));
    expect(response.status).toBe(400);
    const text = await response.text();
    for (const leak of ["selector", "textarea", "userId", "app.example"])
      expect(text).not.toContain(leak);
    expect(counted("invalid")).toBe(2);
    // The valid first sample of the rejected batch is not recorded either.
    expect(metrics.snapshot().histograms).toEqual({});
  });

  it("limits batches per address without spending the shared budget on the rejected ones", async () => {
    const target = build({ maxBatchesPerMinute: 35 });
    const send = (address: string) =>
      post(target, JSON.stringify(batch), { address });
    for (let index = 0; index < 30; index += 1)
      expect((await send("203.0.113.1")).status).toBe(204);
    const limited = await send("203.0.113.1");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    // 30 accepted from the first address; 5 more fit in the shared budget of 35 even though
    // the first address kept knocking.
    for (let index = 0; index < 5; index += 1) await send("203.0.113.1");
    for (let index = 0; index < 5; index += 1)
      expect((await send("203.0.113.2")).status).toBe(204);
    expect((await send("203.0.113.3")).status).toBe(429);
    expect(counted("accepted")).toBe(35);
  });

  it("caps the whole process even when senders have no attributable address", async () => {
    const target = build({ maxBatchesPerMinute: 3 });
    const statuses: number[] = [];
    for (let index = 0; index < 5; index += 1)
      statuses.push((await post(target, JSON.stringify(batch))).status);
    expect(statuses).toEqual([204, 204, 204, 429, 429]);
    expect(counted("rate_limited")).toBe(2);
  });
});
