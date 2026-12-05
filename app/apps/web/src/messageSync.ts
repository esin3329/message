import type { ChatMessage } from "./types";
import { recordResync } from "./vitals/appMetrics";

// B1/B2: incremental recovery runs after the socket has joined the room. Live rows wait
// alongside the read and are reconciled against the same per-room sequence.
export type RoomHead = { roomId: string; lastSeq: number };
export type MessageSlice = { messages: ChatMessage[]; hasMore: boolean };
export type SyncBoundary = { afterSeq: number; beforeSeq: number };

export const headsIntervalMs = 30_000;
export const headsSetupRetryMs = 500;
const headsSetupRetryLimit = 10;
const maxCatchUpRounds = 5;
export const backfillThreshold = 500;
const sliceLimit = 100;

export type RoomSeqSyncDeps = {
  fetchAfter: (afterSeq: number) => Promise<MessageSlice>;
  fetchNewest: () => Promise<MessageSlice>;
  fetchBefore: (beforeSeq: number) => Promise<MessageSlice>;
  onBoundaries?: (boundaries: SyncBoundary[]) => void;
};

export class RoomSeqSync {
  private deliver: (messages: ChatMessage[]) => void = () => undefined;
  private contiguous: number | undefined;
  private ready = false;
  private readOnReady = false;
  private epoch = 0;
  private knownHead = 0;
  private readonly live = new Map<number, ChatMessage>();
  private readingEpoch: number | undefined;
  private readonly loadingBoundaries = new Set<number>();
  private readyCount = 0;
  private resyncStartedAt: number | undefined;

  constructor(
    private readonly deps: RoomSeqSyncDeps,
    private boundaries: SyncBoundary[] = [],
  ) {}

  setDeliver(deliver: (messages: ChatMessage[]) => void): void {
    this.deliver = deliver;
  }

  init(topSeq: number): void {
    if (this.contiguous !== undefined) return;
    this.contiguous = topSeq;
    this.settle();
  }

  onSessionReady(lastSeq: number | null): void {
    this.epoch += 1;
    this.ready = lastSeq !== null;
    this.readOnReady = this.ready;
    this.knownHead = lastSeq ?? 0;
    // The first ready of this room view is the initial load; every later one is a reconnect.
    if (this.ready) this.readyCount += 1;
    this.resyncStartedAt =
      this.ready && this.readyCount > 1 ? performance.now() : undefined;
    this.settle();
  }

  receive(message: ChatMessage): void {
    this.live.set(message.seq, message);
    this.settle();
  }

  onHead(lastSeq: number): void {
    if (!this.ready) return;
    this.knownHead = Math.max(this.knownHead, lastSeq);
    this.settle();
  }

  async loadBoundaryChunk(boundary: SyncBoundary): Promise<void> {
    const { afterSeq, beforeSeq } = boundary;
    const active = this.boundaries.find(
      (current) =>
        current.afterSeq === afterSeq && current.beforeSeq === beforeSeq,
    );
    if (!active || this.loadingBoundaries.has(afterSeq)) return;
    this.loadingBoundaries.add(afterSeq);
    const epoch = this.epoch;
    try {
      const slice = await this.deps.fetchBefore(beforeSeq);
      if (epoch !== this.epoch) return;
      const messages = slice.messages.filter(
        (message) => message.seq > afterSeq,
      );
      if (messages.length) this.deliver(messages);
      const oldest = slice.messages[0]?.seq;
      this.boundaries = this.boundaries.flatMap((current) => {
        if (current !== active) return [current];
        if (!slice.hasMore || oldest === undefined || oldest <= afterSeq + 1)
          return [];
        return [{ afterSeq, beforeSeq: oldest }];
      });
      this.deps.onBoundaries?.(this.boundaries);
    } catch {
      // Keep the marker so the user can try again.
    } finally {
      this.loadingBoundaries.delete(afterSeq);
    }
  }

  // A read confirms the range through its last row and the head known when it began.
  // After that, only consecutive live rows can advance the cursor. Keep any later rows
  // buffered until the missing range has been read.
  private publish(through: number, rows: ChatMessage[]): void {
    const merged = new Map(rows.map((message) => [message.seq, message]));
    while (this.live.has(through + 1)) through += 1;
    for (const [seq, message] of this.live) {
      if (seq > through) continue;
      merged.set(seq, message);
      this.live.delete(seq);
    }
    this.contiguous = through;
    if (merged.size)
      this.deliver([...merged.values()].sort((a, b) => a.seq - b.seq));
  }

  private settle(): void {
    if (
      !this.ready ||
      this.contiguous === undefined ||
      this.readingEpoch === this.epoch
    )
      return;
    if (!this.readOnReady) this.publish(this.contiguous, []);
    if (
      this.readOnReady ||
      this.live.size > 0 ||
      this.knownHead > this.contiguous
    )
      void this.catchUp();
  }

  private async readForward(
    after: number,
    epoch: number,
  ): Promise<ChatMessage[]> {
    const rows: ChatMessage[] = [];
    for (;;) {
      const slice = await this.deps.fetchAfter(after);
      if (epoch !== this.epoch) return [];
      rows.push(...slice.messages);
      const last = slice.messages.at(-1);
      if (!slice.hasMore || !last || last.seq <= after) return rows;
      after = last.seq;
    }
  }

  private async readNewest(epoch: number): Promise<ChatMessage[]> {
    let slice = await this.deps.fetchNewest();
    const rows: ChatMessage[] = [];
    for (let fetched = 0; fetched < backfillThreshold; fetched += sliceLimit) {
      if (epoch !== this.epoch) return [];
      const oldest = slice.messages[0]?.seq;
      rows.unshift(...slice.messages);
      if (
        !slice.hasMore ||
        oldest === undefined ||
        fetched + sliceLimit >= backfillThreshold
      )
        break;
      slice = await this.deps.fetchBefore(oldest);
    }
    return rows;
  }

  private async catchUp(): Promise<void> {
    const epoch = this.epoch;
    this.readingEpoch = epoch;
    try {
      for (let round = 0; round < maxCatchUpRounds; round += 1) {
        const after = this.contiguous ?? 0;
        const head = this.knownHead;
        this.readOnReady = false;
        const newest = head - after > backfillThreshold;
        const rows = newest
          ? await this.readNewest(epoch)
          : await this.readForward(after, epoch);
        if (epoch !== this.epoch) return;
        const oldest = rows[0]?.seq;
        if (newest && oldest !== undefined && oldest > after + 1) {
          this.boundaries = [
            ...this.boundaries,
            { afterSeq: after, beforeSeq: oldest },
          ];
          this.deps.onBoundaries?.(this.boundaries);
        }
        this.publish(Math.max(after, head, rows.at(-1)?.seq ?? 0), rows);
        if (this.live.size === 0 && this.knownHead <= (this.contiguous ?? 0)) {
          this.finishResync(epoch, "ok");
          return;
        }
      }
    } catch {
      // The next heads poll, session:ready or live gap can try again.
      this.finishResync(epoch, "failed");
    } finally {
      if (this.readingEpoch === epoch) this.readingEpoch = undefined;
    }
  }

  // E3: a reconnect's gap fill is measured once, from session:ready to the first terminal
  // result of that connection's read (caught up, or failed). A failure that a later poll
  // repairs is not measured again.
  private finishResync(epoch: number, outcome: "ok" | "failed"): void {
    if (epoch !== this.epoch || this.resyncStartedAt === undefined) return;
    recordResync(performance.now() - this.resyncStartedAt, outcome);
    this.resyncStartedAt = undefined;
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
