import type { ChatMessage } from "./types";

// B1: receiver-side recovery of messages whose live broadcast never arrived. Framework-free so
// the timing and ordering rules can be tested with a fake clock and a mock server.
//
// Three independent paths feed it: a live message whose seq skips ahead (gap), the periodic
// sync:heads comparison (the last message of a room, which no later message can reveal), and a
// reconnect, which triggers one sync:heads. All of them end in the same afterSeq read.

export type RoomHead = { roomId: string; lastSeq: number };
export type MessageSlice = { messages: ChatMessage[]; hasMore: boolean };

export const headsIntervalMs = 30_000;
export const headsSetupRetryMs = 500;
const headsSetupRetryLimit = 10;
// Reads started by one trigger. Every extra round needs fresh input to still be behind, so
// hitting the cap means the server keeps contradicting itself; the next trigger retries.
const maxCatchUpRounds = 5;

export type RoomSeqSyncDeps = {
  // Reads one window of messages with seq > afterSeq, ascending (GET .../messages?afterSeq=).
  fetchAfter: (afterSeq: number) => Promise<MessageSlice>;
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
  // Highest room head reported by sync:heads.
  private knownHead = 0;
  private running = false;

  constructor(private readonly deps: RoomSeqSyncDeps) {}

  setDeliver(deliver: (message: ChatMessage) => void): void {
    this.deliver = deliver;
  }

  // The newest seq of the first history page; call once the initial history response arrives.
  init(topSeq: number): void {
    if (this.ready) return;
    this.ready = true;
    this.contiguous = topSeq;
    this.settle();
  }

  // A seq arrived live (message:new) or through our own ack.
  observe(seq: number): void {
    if (this.ready && seq <= this.contiguous) return;
    this.ahead.add(seq);
    if (this.ready) this.settle();
  }

  // sync:heads answered with this room's lastSeq.
  onHead(lastSeq: number): void {
    this.knownHead = Math.max(this.knownHead, lastSeq);
    if (this.ready) this.settle();
  }

  private fold(upTo: number): void {
    this.contiguous = Math.max(this.contiguous, upTo);
    for (const seq of this.ahead)
      if (seq <= this.contiguous) this.ahead.delete(seq);
    while (this.ahead.delete(this.contiguous + 1)) this.contiguous += 1;
  }

  private get behind(): boolean {
    return this.ahead.size > 0 || this.knownHead > this.contiguous;
  }

  private settle(): void {
    this.fold(this.contiguous);
    if (!this.behind) return;
    if (!this.running) void this.catchUp();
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
          for (const message of slice.messages) this.deliver(message);
          const last = slice.messages.at(-1);
          if (last) after = Math.max(after, last.seq);
          if (!slice.hasMore) break;
        }
        // The read returned every row above the old contiguous point, so seqs missing below
        // `after` (or between the last row and the head) are deleted rows, not lost messages.
        this.fold(Math.max(after, head));
        if (!this.behind) return;
      }
    } catch {
      // The next heads poll, reconnect, or live gap retries; nothing else to do here.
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
