import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Callback = (metric: unknown) => void;
const registered: Record<string, Callback> = {};
let targetOption: ((node: Node | null) => string | undefined) | undefined;

vi.mock("web-vitals/attribution", () => ({
  onLCP: (callback: Callback) => {
    registered.lcp = callback;
  },
  onCLS: (callback: Callback) => {
    registered.cls = callback;
  },
  onINP: (
    callback: Callback,
    options?: { generateTarget?: (node: Node | null) => string | undefined },
  ) => {
    registered.inp = callback;
    targetOption = options?.generateTarget;
  },
}));

const fetchMock = vi.fn(() =>
  Promise.resolve(new Response(null, { status: 204 })),
);

async function load() {
  vi.resetModules();
  const [index, appMetrics] = await Promise.all([
    import("./index"),
    import("./appMetrics"),
  ]);
  return { ...index, ...appMetrics };
}

async function started(random = 0) {
  const vitals = await load();
  expect(vitals.startWebVitals({ sampleRate: 0.5 }, () => random)).toBe(true);
  // The attribution chunk is imported asynchronously.
  await vi.waitFor(() => expect(registered.inp).toBeDefined());
  return vitals;
}

function hide() {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "hidden",
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  for (const key of Object.keys(registered)) delete registered[key];
  targetOption = undefined;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState({}, "", "/rooms/3f2a9c1e-secret-room?token=abc");
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("E3 startWebVitals", () => {
  it("does nothing when collection is not enabled", async () => {
    const vitals = await load();
    expect(vitals.startWebVitals(null, () => 0)).toBe(false);
    vitals.recordAckRoundTrip(10, "ok");
    hide();
    expect(registered.lcp).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays out when this page load is not sampled", async () => {
    const vitals = await load();
    expect(vitals.startWebVitals({ sampleRate: 0.5 }, () => 0.5)).toBe(false);
    vitals.recordAckRoundTrip(10, "ok");
    hide();
    expect(registered.lcp).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("starts at most once per page load", async () => {
    const vitals = await started();
    expect(vitals.startWebVitals({ sampleRate: 1 }, () => 0)).toBe(false);
  });

  it("reports on hide with no credentials, no referrer and categories only", async () => {
    const vitals = await started();
    registered.lcp!({
      id: "lcp-1",
      value: 2100.46,
      url: "https://app.example/hero.png",
    });
    registered.cls!({ id: "cls-1", value: 0.08 });
    registered.inp!({
      id: "inp-1",
      value: 180,
      attribution: {
        interactionTarget: "#root > main > form > textarea.composer",
        inputDelay: 10,
        processingDuration: 90,
        presentationDelay: 80,
        longAnimationFrameEntries: [
          { scripts: [{ sourceURL: "https://app.example/a.js" }] },
        ],
      },
    });
    vitals.recordAckRoundTrip(55.55, "ok");
    vitals.recordResync(930, "failed");
    hide();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(new URL(url, "http://localhost").pathname).toBe("/api/web-vitals");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      keepalive: true,
      mode: "cors",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
    });
    expect(Object.keys(init.headers as object)).toEqual(["Content-Type"]);
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      v: 1,
      samples: [
        { metric: "lcp", value: 2100.5, page: "room" },
        { metric: "cls", value: 0.08, page: "room" },
        {
          metric: "inp",
          value: 180,
          page: "room",
          target: "other",
          inputDelay: 10,
          processing: 90,
          presentation: 80,
        },
        { metric: "ack_rtt", value: 55.6, outcome: "ok" },
        { metric: "resync", value: 930, outcome: "failed" },
      ],
    });
    for (const leak of [
      "secret-room",
      "token",
      "textarea",
      "app.example",
      "composer",
    ])
      expect(init.body).not.toContain(leak);
  });

  it("asks the library for a UI category instead of a selector", async () => {
    await started();
    document.body.innerHTML = `<form><textarea id="composer"></textarea></form>`;
    expect(targetOption?.(document.getElementById("composer"))).toBe(
      "text_input",
    );
    expect(targetOption?.(null)).toBe("other");
  });

  it("counts one metric instance once, even if the library reports it again", async () => {
    await started();
    registered.lcp!({ id: "lcp-1", value: 1000 });
    registered.lcp!({ id: "lcp-1", value: 4000 });
    hide();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
        .body as string,
    );
    expect(body.samples).toEqual([
      { metric: "lcp", value: 1000, page: "room" },
    ]);
  });

  it("sends a sample that the library reports after the page already went hidden", async () => {
    const vitals = await started();
    vitals.recordAckRoundTrip(5, "ok");
    hide();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    registered.cls!({ id: "cls-late", value: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(
      (fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1]
        .body as string,
    );
    expect(body.samples).toEqual([{ metric: "cls", value: 0, page: "room" }]);
  });

  it("does not make an unhandled rejection of a failed request", async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.reject(new TypeError("offline")),
    );
    const vitals = await started();
    vitals.recordAckRoundTrip(5, "ok");
    expect(() => hide()).not.toThrow();
    await Promise.resolve();
  });
});
