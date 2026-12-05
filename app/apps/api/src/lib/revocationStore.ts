// H1: the registry of session families whose revocation this process has decided (F01).
//
// Contract every implementation must keep:
//   - SYNCHRONOUS. `mark` takes effect before it returns; a continuation that runs afterwards
//     observes it with no asynchronous gap. The E1 broadcast boundary ("a revocation decided
//     before the emit is always honoured") and the E2 session cache re-check depend on this. A
//     store backed by a network service (Redis) cannot meet it as is: that move needs the H1
//     redesign (check at send time, or an outbox), not just a different class.
//   - Process-local in the default implementation. Another instance does not learn about a
//     revocation; only the database stays authoritative across processes. Run one instance.
//
// A committed revocation is recorded as a single boolean per family — one constant entry
// regardless of how many revoke requests succeed afterwards (N09). A boolean alone is not
// enough while attempts can still roll back: if attempt B commits its revocation and a slower
// attempt A had marked the same family, A's rollback must not erase the record of B's committed
// revocation, or a held stale batch could still be delivered (F01 mark-overwrite race). An
// entry therefore keeps the count of outstanding in-flight attempts alongside the committed
// flag, and disappears only when no committed revocation remains and every in-flight attempt
// has rolled back.
export interface RevocationStore {
  // Marks `familyId` revoked BEFORE the write that records the revocation. Returns the owner
  // token of this attempt; only that token may commit or roll the attempt back.
  mark(familyId: string): symbol;
  // The attempt's write committed: the family stays revoked with a constant-size entry.
  commit(familyId: string, owner: symbol): void;
  // The attempt's write failed. Removes only this attempt's mark; the entry survives while a
  // committed revocation or another in-flight attempt still holds it. Returns true when the
  // family is no longer revoked in this store afterwards.
  rollback(familyId: string, owner: symbol): boolean;
  isRevoked(familyId: string): boolean;
}

type RevocationMark = {
  committed: boolean;
  pending: number;
  committedAt: number;
};

const sweepIntervalMs = 60_000;

export class InMemoryRevocationStore implements RevocationStore {
  private readonly families = new Map<string, RevocationMark>();
  // Marks made by attempts that are still inside their DB write, so a failed attempt rolls
  // back only marks it still owns (F01 unmark-ownership race).
  private readonly pendingMarks = new Map<symbol, string>();
  private lastSweep = 0;

  // `retentionMs` is how long a committed entry is useful: once the family's absolute expiry
  // has passed, no token of it can be presented any more.
  constructor(private readonly retentionMs: number) {}

  mark(familyId: string): symbol {
    const owner = Symbol(familyId);
    const existing = this.families.get(familyId);
    if (existing) {
      existing.pending += 1;
    } else {
      this.families.set(familyId, {
        committed: false,
        pending: 1,
        committedAt: 0,
      });
    }
    this.pendingMarks.set(owner, familyId);
    this.sweep();
    return owner;
  }

  commit(familyId: string, owner: symbol): void {
    if (!this.pendingMarks.delete(owner)) return;
    const mark = this.families.get(familyId);
    if (!mark) return;
    if (!mark.committed) {
      mark.committed = true;
      mark.committedAt = Date.now();
    }
    mark.pending -= 1;
  }

  rollback(familyId: string, owner: symbol): boolean {
    if (!this.pendingMarks.delete(owner)) return false;
    const mark = this.families.get(familyId);
    if (!mark) return false;
    mark.pending -= 1;
    if (!mark.committed && mark.pending <= 0) {
      this.families.delete(familyId);
      return true;
    }
    return false;
  }

  isRevoked(familyId: string): boolean {
    return this.families.has(familyId);
  }

  // Bounds the map. `pending` marks are at most one per in-flight request, so only `committed`
  // entries need their age swept — and a fresh mark must not push that sweep back (N09).
  private sweep(): void {
    const now = Date.now();
    if (now - this.lastSweep < sweepIntervalMs) return;
    this.lastSweep = now;
    for (const [id, mark] of this.families)
      if (mark.committed && now - mark.committedAt > this.retentionMs)
        this.families.delete(id);
  }
}
