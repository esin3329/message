import type { ChatMessage } from "./types";

// B1: receiver-side recovery of messages whose live broadcast never arrived. Framework-free so
// the timing and ordering rules can be tested with a fake clock and a mock server.
//
// Three independent paths feed it: a live message whose seq skips ahead (gap), the periodic
// sync:heads comparison (the last message of a room, which no later message can reveal), and a
// reconnect, which triggers one sync:heads. All of them end in the same afterSeq read.

export type RoomHead = { roomId: string; lastSeq: number };
export type MessageSlice = { messages: ChatMessage[]; hasMore: boolean };
// B2: a reconnect gap too big to pull forward at once. Everything between the old cache and
// belowSeq is known to exist but not loaded yet; the UI loads it on demand when the boundary
// marker scrolls into view.
export type SyncBoundary = { belowSeq: number };

export const headsIntervalMs = 30_000;
export const headsSetupRetryMs = 500;
const headsSetupRetryLimit = 10;
// Reads started by one trigger. Every extra round needs fresh input to still be behind, so
// hitting the cap means the server keeps contradicting itself; the next trigger retries.
const maxCatchUpRounds = 5;
// B2: a gap larger than this is filled newest-first (500 rows) and the rest becomes a boundary.
export const backfillThreshold = 500;
export const backfillWindowSize = 500;
// B2: one sync read fetches at most this many rows.
export const syncSliceLimit = 100;

export type RoomSeqSyncDeps = {
  // Reads one window of messages with seq > afterSeq, ascending (GET .../messages?afterSeq=).
  fetchAfter: (afterSeq: number) => Promise<MessageSlice>;
  // B2 large-gap path. Both are provided by the app; older test setups may omit them, in which
  // case every gap is filled forward regardless of size.
  // Reads the newest rows of the room, ascending (GET .../messages?limit=).
  fetchNewest?: (limit: number) => Promise<MessageSlice>;
  // Reads the newest rows below beforeSeq, ascending (GET .../messages?beforeSeq=).
  fetchBefore?: (beforeSeq: number, limit: number) => Promise<MessageSlice>;
  // B2: reports the boundary so the UI can draw a marker and load the rest on demand.
  onBoundary?: (boundary: SyncBoundary | null) => void;
};

export class RoomSeqSync {
  // Hands a recovered message to the message list; the list drops ids it already shows.
  private deliver: (message: ChatMessage) => void = () => undefined;
  // Until init() the room's baseline is unknown and observations are only remembered.
  private ready = false;
  // Everything with seq <= contiguous is known: shown, or confirmed absent (deleted) by the server.
  private contiguous = 0;
  // Seqs seen beyond contiguous + 1: something below them is still missing.
  private readonly ahead = new Set<number>();
  // Highest room head reported by sync:heads or session:ready.
  private knownHead = 0;
  // Highest seq ever delivered or observed (B2): the anchor for reads above a boundary.
  private maxSeen = 0;
  // B2: set when a too-big gap was filled newest-first; the region below is loaded on demand.
  private boundary: SyncBoundary | null = null;
  private running = false;
  private loadingBoundary = false;

  constructor(private readonly deps: RoomSeqSyncDeps) {}

  setDeliver(deliver: (message: ChatMessage) => void): void {
    this.deliver = deliver;
  }

  // The newest seq of the first history page; call once the initial history response arrives.
  init(topSeq: number): void {
    if (this.ready) return;
    this.ready = true;
    this.contiguous = topSeq;
    this.maxSeen = Math.max(this.maxSeen, topSeq);
    this.settle();
  }

  // A seq arrived live (message:new) or through our own ack.
  observe(seq: number): void {
    this.maxSeen = Math.max(this.maxSeen, seq);
    if (this.ready && seq <= this.contiguous) return;
    this.ahead.add(seq);
    if (this.ready) this.settle();
  }

  // sync:heads or session:ready answered with this room's lastSeq. A gap within the backfill
  // threshold is filled forward; a bigger one is filled newest-first with a boundary below it.
  onHead(lastSeq: number): void {
    this.knownHead = Math.max(this.knownHead, lastSeq);
    if (!this.ready) return;
    if (
      this.boundary === null &&
      this.knownHead - this.contiguous > backfillThreshold &&
      this.deps.fetchNewest &&
      this.deps.fetchBefore
    ) {
      if (!this.running) void this.backfill();
      return;
    }
    this.settle();
  }

  // B2: fills one window of the boundary when its marker scrolled into view. Returns whether a
  // boundary is (still) active; when the last window closes the boundary disappears.
  async loadBoundaryChunk(): Promise<boolean> {
    if (!this.boundary || !this.deps.fetchBefore) return false;
    if (this.loadingBoundary) return true;
    this.loadingBoundary = true;
    try {
      const belowSeq = this.boundary.belowSeq;
      const slice = await this.deps.fetchBefore(belowSeq, syncSliceLimit);
      if (slice.messages.length === 0) {
        // Nothing exists below the boundary: rows below the old cache were deleted.
        this.clearBoundary();
        return false;
      }
      let minSeq = belowSeq;
      for (const message of slice.messages) {
        this.note(message.seq);
        this.deliver(message);
        minSeq = Math.min(minSeq, message.seq);
      }
      if (minSeq <= this.contiguous + 1) this.clearBoundary();
      else {
        this.boundary = { belowSeq: minSeq };
        this.deps.onBoundary?.(this.boundary);
      }
      return this.boundary !== null;
    } catch {
      // The marker stays; scrolling or the next trigger tries again.
      return true;
    } finally {
      this.loadingBoundary = false;
    }
  }

  private clearBoundary(): void {
    this.boundary = null;
    this.deps.onBoundary?.(null);
    this.settle();
  }

  // Records a seq this sync itself delivered, so fold() can walk contiguous over it.
  private note(seq: number): void {
    this.maxSeen = Math.max(this.maxSeen, seq);
    this.ahead.add(seq);
  }

  private fold(upTo: number): void {
    this.contiguous = Math.max(this.contiguous, upTo);
    for (const seq of this.ahead)
      if (seq <= this.contiguous) this.ahead.delete(seq);
    while (this.ahead.delete(this.contiguous + 1)) this.contiguous += 1;
  }

  // While a boundary is pending, only the region above the loaded block is this class's job;
  // the region below it belongs to loadBoundaryChunk().
  private get behindBoundary(): boolean {
    return this.knownHead > this.maxSeen;
  }

  private get behind(): boolean {
    return this.ahead.size > 0 || this.knownHead > this.contiguous;
  }

  private settle(): void {
    this.fold(this.contiguous);
    if (this.boundary) {
      if (this.behindBoundary && !this.running) void this.topUp();
      return;
    }
    if (!this.behind) return;
    if (!this.running) void this.catchUp();
  }

  // B2: fills what was missed above the loaded block (a live message whose broadcast never
  // arrived) without touching the boundary region below it.
  private async topUp(): Promise<void> {
    this.running = true;
    try {
      for (let round = 0; round < maxCatchUpRounds; round += 1) {
        let after = this.maxSeen;
        for (;;) {
          const slice = await this.deps.fetchAfter(after);
          for (const message of slice.messages) {
            this.note(message.seq);
            this.deliver(message);
          }
          const last = slice.messages.at(-1);
          if (last) after = Math.max(after, last.seq);
          if (!slice.hasMore) break;
        }
        this.maxSeen = Math.max(this.maxSeen, after);
        if (!this.behindBoundary) return;
      }
    } catch {
      // The next heads poll, reconnect, or live gap retries.
    } finally {
      this.running = false;
    }
  }

  private async catchUp(): Promise<void> {
    this.running = true;
    try {
      for (let round = 0; round < maxCatchUpRounds; round += 1) {
        // A head reported before the read is guaranteed to be inside what the read returns.
        const head = this.knownHead;
        let after = this.contiguous;
        for (;;) {
          const slice = await this.deps.fetchAfter(after);
          for (const message of slice.messages) {
            this.note(message.seq);
            this.deliver(message);
          }
          const last = slice.messages.at(-1);
          if (last) after = Math.max(after, last.seq);
          if (!slice.hasMore) break;
        }
        // The read returned every row above the old contiguous point, so seqs missing below
        // `after` (or between the last row and the head) are deleted rows, not lost messages.
        this.maxSeen = Math.max(this.maxSeen, after);
        this.fold(Math.max(after, head));
        if (!this.behind) return;
      }
    } catch {
      // The next heads poll, reconnect, or live gap retries; nothing else to do here.
    } finally {
      this.running = false;
    }
  }

  // B2: fills a too-big gap newest-first — the newest 500 rows plus whatever arrived after the
  // reported head — and leaves the older remainder as a boundary for the UI to load on demand.
  private async backfill(): Promise<void> {
    this.running = true;
    try {
      let minSeq = Number.POSITIVE_INFINITY;
      let fetched = 0;
      let hasMore = true;
      const take = (slice: MessageSlice): void => {
        for (const message of slice.messages) {
          this.note(message.seq);
          this.deliver(message);
          minSeq = Math.min(minSeq, message.seq);
        }
        fetched += slice.messages.length;
        hasMore = slice.hasMore;
      };
      take(await this.deps.fetchNewest!(syncSliceLimit));
      while (
        hasMore &&
        fetched > 0 &&
        fetched < backfillWindowSize &&
        minSeq > this.contiguous + 1
      ) {
        take(await this.deps.fetchBefore!(minSeq, syncSliceLimit));
      }
      if (fetched === 0 || minSeq <= this.contiguous + 1) {
        // Smaller than it looked (messages were deleted meanwhile): forward catchUp covers it.
        this.settle();
        return;
      }
      this.boundary = { belowSeq: minSeq };
      this.deps.onBoundary?.(this.boundary);
      // Messages that arrived above the head while backfilling were caught by live delivery;
      // anything missed is topped up on the next settle().
      this.settle();
    } catch {
      // The next heads poll, reconnect, or live gap retries.
    } finally {
      this.running = false;
    }
  }
}

export type HeadsResult =
  { kind: "ok"; rooms: RoomHead[] } | { kind: "pending" } | { kind: "failed" };
export type HeadsPollerDeps = {
  isConnected: () => boolean;
  isVisible: () => boolean;
  request: () => Promise<HeadsResult>;
};

// Asks the server for every room's lastSeq while the socket is connected AND the document is
// visible: once when that becomes true (connect, reconnect, tab shown again), then every 30
// seconds. Nothing is sent while hidden. The first request after a connect can land before the
// server finished joining rooms (SESSION_SETUP_PENDING), so it is retried shortly.
export class HeadsPoller {
  private readonly listeners = new Set<(rooms: RoomHead[]) => void>();
  private interval: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private polling = false;
  // Bumped by stop() so a response that was in flight when the poller stopped is dropped.
  private epoch = 0;

  constructor(private readonly deps: HeadsPollerDeps) {}

  subscribe(listener: (rooms: RoomHead[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Call whenever the connection or the visibility may have changed.
  update(): void {
    const shouldRun = this.deps.isConnected() && this.deps.isVisible();
    if (!shouldRun) {
      this.stop();
      return;
    }
    if (this.interval !== undefined) return;
    this.interval = setInterval(() => {
      void this.poll(0);
    }, headsIntervalMs);
    void this.poll(0);
  }

  stop(): void {
    this.epoch += 1;
    clearInterval(this.interval);
    clearTimeout(this.retry);
    this.interval = undefined;
    this.retry = undefined;
    this.polling = false;
  }

  private async poll(attempt: number): Promise<void> {
    if (this.polling && attempt === 0) return;
    const epoch = this.epoch;
    this.polling = true;
    let result: HeadsResult;
    try {
      result = await this.deps.request();
    } catch {
      result = { kind: "failed" };
    }
    if (epoch !== this.epoch) return;
    this.polling = false;
    if (result.kind === "ok") {
      for (const listener of this.listeners) listener(result.rooms);
      return;
    }
    if (result.kind === "pending" && attempt < headsSetupRetryLimit)
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.poll(attempt + 1);
      }, headsSetupRetryMs);
  }
}
