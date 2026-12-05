import { describe, expect, it } from "vitest";
import { InMemoryRevocationStore } from "./revocationStore.js";

const retention = 7 * 24 * 60 * 60 * 1000;

describe("InMemoryRevocationStore (H1)", () => {
  it("reports a family revoked from the moment it is marked, before anything is committed", () => {
    const store = new InMemoryRevocationStore(retention);
    expect(store.isRevoked("f1")).toBe(false);
    store.mark("f1");
    expect(store.isRevoked("f1")).toBe(true);
    expect(store.isRevoked("f2")).toBe(false);
  });

  it("forgets a family whose only attempt rolled back, and says so", () => {
    const store = new InMemoryRevocationStore(retention);
    const owner = store.mark("f1");
    expect(store.rollback("f1", owner)).toBe(true);
    expect(store.isRevoked("f1")).toBe(false);
  });

  it("keeps a committed revocation when a slower attempt on the same family rolls back", () => {
    const store = new InMemoryRevocationStore(retention);
    const slow = store.mark("f1");
    const fast = store.mark("f1");
    store.commit("f1", fast);
    expect(store.rollback("f1", slow)).toBe(false);
    expect(store.isRevoked("f1")).toBe(true);
  });

  it("keeps the family while another attempt is still in flight", () => {
    const store = new InMemoryRevocationStore(retention);
    const first = store.mark("f1");
    const second = store.mark("f1");
    expect(store.rollback("f1", first)).toBe(false);
    expect(store.isRevoked("f1")).toBe(true);
    expect(store.rollback("f1", second)).toBe(true);
    expect(store.isRevoked("f1")).toBe(false);
  });

  it("lets an attempt commit or roll back only once, and only with its own token", () => {
    const store = new InMemoryRevocationStore(retention);
    const owner = store.mark("f1");
    store.commit("f1", owner);
    expect(store.rollback("f1", owner)).toBe(false);
    expect(store.rollback("f1", Symbol("forged"))).toBe(false);
    expect(store.isRevoked("f1")).toBe(true);
  });
});
