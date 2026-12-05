import { afterEach, describe, expect, it } from "vitest";
import { metrics } from "./metrics.js";
import {
  batchSchema,
  maxSamplesPerBatch,
  recordBatch,
  valueLimits,
  type VitalsBatch,
} from "./webVitals.js";

afterEach(() => metrics.reset());

// The same literal is asserted by the web collector's test (apps/web/src/vitals/collector.test.ts).
const sharedFixture = {
  v: 1,
  samples: [
    { metric: "lcp", value: 1800, page: "room" },
    { metric: "cls", value: 0.0421, page: "room" },
    {
      metric: "inp",
      value: 184,
      page: "room",
      target: "text_input",
      inputDelay: 12,
      processing: 96,
      presentation: 76,
    },
    { metric: "ack_rtt", value: 64, outcome: "ok" },
    { metric: "resync", value: 820, outcome: "ok" },
  ],
};

describe("E3 batch contract", () => {
  it("accepts the shared fixture", () => {
    expect(batchSchema.safeParse(sharedFixture).success).toBe(true);
  });

  it.each([
    [
      "an unknown top-level key",
      { ...sharedFixture, url: "https://a.example/x" },
    ],
    ["a missing version", { samples: sharedFixture.samples }],
    ["another version", { ...sharedFixture, v: 2 }],
    ["an empty batch", { v: 1, samples: [] }],
    [
      "too many samples",
      {
        v: 1,
        samples: Array.from({ length: maxSamplesPerBatch + 1 }, () => ({
          metric: "ack_rtt",
          value: 1,
          outcome: "ok",
        })),
      },
    ],
    [
      "a selector next to the category",
      {
        v: 1,
        samples: [
          {
            metric: "inp",
            value: 100,
            page: "room",
            target: "text_input",
            inputDelay: 1,
            processing: 1,
            presentation: 1,
            selector: "#root > div > textarea",
          },
        ],
      },
    ],
    [
      "an id field",
      {
        v: 1,
        samples: [{ metric: "ack_rtt", value: 1, outcome: "ok", roomId: "r1" }],
      },
    ],
    [
      "a page that is not a category",
      { v: 1, samples: [{ metric: "lcp", value: 1, page: "/rooms/abc123" }] },
    ],
    [
      "a target that is a selector",
      {
        v: 1,
        samples: [
          {
            metric: "inp",
            value: 1,
            page: "room",
            target: "div#app>button.send",
            inputDelay: 1,
            processing: 1,
            presentation: 1,
          },
        ],
      },
    ],
    [
      "an unknown outcome",
      { v: 1, samples: [{ metric: "ack_rtt", value: 1, outcome: "boom" }] },
    ],
    ["an unknown metric", { v: 1, samples: [{ metric: "fcp", value: 1 }] }],
    [
      "a string value",
      { v: 1, samples: [{ metric: "ack_rtt", value: "5", outcome: "ok" }] },
    ],
    [
      "a negative value",
      { v: 1, samples: [{ metric: "ack_rtt", value: -1, outcome: "ok" }] },
    ],
    [
      "a value above its range",
      {
        v: 1,
        samples: [
          { metric: "ack_rtt", value: valueLimits.ack + 1, outcome: "ok" },
        ],
      },
    ],
    [
      "a missing phase",
      {
        v: 1,
        samples: [{ metric: "inp", value: 1, page: "room", target: "button" }],
      },
    ],
  ])("rejects %s", (_name, body) => {
    expect(batchSchema.safeParse(body).success).toBe(false);
  });
});

describe("E3 recording", () => {
  it("records every sample under its closed labels and nothing else", () => {
    recordBatch(batchSchema.parse(sharedFixture) as VitalsBatch);
    const { histograms, rejected } = metrics.snapshot();
    expect(rejected).toBeUndefined();
    expect(Object.keys(histograms).sort()).toEqual([
      "client.resync_gap_fill{outcome=ok}",
      "client.send_ack_rtt{outcome=ok}",
      "web_vitals.cls{page=room}",
      "web_vitals.inp_phase{phase=input,target=text_input}",
      "web_vitals.inp_phase{phase=presentation,target=text_input}",
      "web_vitals.inp_phase{phase=processing,target=text_input}",
      "web_vitals.inp{page=room,target=text_input}",
      "web_vitals.lcp{page=room}",
    ]);
    expect(histograms["web_vitals.lcp{page=room}"]!.buckets["2000"]).toBe(1);
    expect(
      histograms["web_vitals.inp{page=room,target=text_input}"]!.buckets["200"],
    ).toBe(1);
  });

  it("cannot grow past the series bound of any metric, whatever the senders do", () => {
    const pages = ["auth", "room_list", "room", "other"] as const;
    const targets = ["text_input", "button", "link", "other"] as const;
    for (const page of pages)
      for (const target of targets)
        recordBatch({
          v: 1,
          samples: [
            { metric: "lcp", value: 1, page },
            { metric: "cls", value: 0, page },
            {
              metric: "inp",
              value: 1,
              page,
              target,
              inputDelay: 1,
              processing: 1,
              presentation: 1,
            },
          ],
        });
    const snapshot = metrics.snapshot();
    expect(snapshot.rejected).toBeUndefined();
    expect(Object.keys(snapshot.histograms).length).toBe(4 + 4 + 16 + 12);
  });
});
