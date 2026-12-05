import { describe, expect, it } from "vitest";
import { defaultSampleRate, readVitalsConfig } from "./config";

describe("E3 vitals config", () => {
  it('is off unless the flag is exactly "true"', () => {
    for (const flag of [undefined, "", "false", "1", "TRUE", "yes", " true"])
      expect(readVitalsConfig({ VITE_WEB_VITALS: flag })).toBeNull();
  });

  it("uses the default sample rate when none is given", () => {
    expect(readVitalsConfig({ VITE_WEB_VITALS: "true" })).toEqual({
      sampleRate: defaultSampleRate,
    });
    expect(
      readVitalsConfig({
        VITE_WEB_VITALS: "true",
        VITE_WEB_VITALS_SAMPLE_RATE: " ",
      }),
    ).toEqual({ sampleRate: defaultSampleRate });
  });

  it("accepts a rate in (0, 1]", () => {
    for (const rate of ["0.01", "0.5", "1"])
      expect(
        readVitalsConfig({
          VITE_WEB_VITALS: "true",
          VITE_WEB_VITALS_SAMPLE_RATE: rate,
        }),
      ).toEqual({ sampleRate: Number(rate) });
  });

  it("stays off for a rate it cannot read, instead of collecting more than intended", () => {
    for (const rate of ["0", "-1", "1.5", "abc", "NaN", "Infinity", "10%"])
      expect(
        readVitalsConfig({
          VITE_WEB_VITALS: "true",
          VITE_WEB_VITALS_SAMPLE_RATE: rate,
        }),
      ).toBeNull();
  });
});
