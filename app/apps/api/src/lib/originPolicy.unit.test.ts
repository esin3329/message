import { describe, expect, it } from "vitest";
import { checkOrigin, type OriginDecision } from "./originPolicy.js";

// D3: one case per row of the design table, with synthetic header values only.
const allowed = ["http://localhost:5173", "https://app.example.com"];
const decide = (
  origin: string | undefined,
  secFetchSite: string | undefined,
  list: readonly string[] = allowed,
): OriginDecision => checkOrigin({ origin, secFetchSite }, list);

describe("checkOrigin", () => {
  it.each(["same-origin", "same-site", "cross-site", "none", undefined])(
    "allows a listed Origin whatever Sec-Fetch-Site says (%s)",
    (site) => {
      expect(decide("https://app.example.com", site)).toBe("allow");
      expect(decide("http://localhost:5173", site)).toBe("allow");
    },
  );

  it.each(["same-origin", "same-site", "cross-site", "none", undefined])(
    "rejects an unlisted Origin even when Sec-Fetch-Site is %s",
    (site) => {
      expect(decide("https://evil.example.net", site)).toBe("reject");
    },
  );

  it("rejects Origin: null even for a same-origin Sec-Fetch-Site", () => {
    expect(decide("null", "same-origin")).toBe("reject");
    expect(decide("null", undefined)).toBe("reject");
  });

  it("without Origin allows only Sec-Fetch-Site: same-origin", () => {
    expect(decide(undefined, "same-origin")).toBe("allow");
    for (const site of ["same-site", "cross-site", "none", undefined, ""])
      expect(decide(undefined, site)).toBe("reject");
  });

  it("compares scheme, host and port exactly", () => {
    const local = ["http://localhost:5173"];
    for (const origin of [
      "http://127.0.0.1:5173",
      "http://localhost:5174",
      "https://localhost:5173",
      "http://localhost",
      "http://localhost:5173/",
      "http://LOCALHOST:5173",
      "http://localhost:5173.evil.example",
      "http://sub.localhost:5173",
      "",
    ])
      expect(decide(origin, "same-origin", local)).toBe("reject");
  });

  it("rejects everything when no origin is allowed", () => {
    expect(decide("http://localhost:5173", "same-origin", [])).toBe("reject");
  });
});
