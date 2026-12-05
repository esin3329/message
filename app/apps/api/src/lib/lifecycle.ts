// G3: process lifecycle. Every piece of work that can touch the database registers here, so a
// shutdown can (1) refuse new work and (2) know when the work already running has finished.
// Only after both may the database connection be closed.
//
// Usage: `const end = lifecycle.begin(); if (!end) return refused; try { ... } finally { end(); }`.
// `begin()` returns undefined once shutdown started. The work must stay registered until the
// database operation itself has settled, not merely until its caller stopped waiting (a timed
// out probe whose query is still running is still work).

export type WorkEnd = () => void;

class Lifecycle {
  #closed = false;
  #active = 0;
  #idleWaiters: (() => void)[] = [];

  // True from the moment shutdown starts. /api/ready reports it as 503.
  isClosed(): boolean {
    return this.#closed;
  }

  // Number of registered tasks that have not ended yet.
  active(): number {
    return this.#active;
  }

  begin(): WorkEnd | undefined {
    if (this.#closed) return undefined;
    this.#active += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#active -= 1;
      if (this.#active === 0) this.#wake();
    };
  }

  // Refuses new work from now on. Work that already began keeps running.
  close(): void {
    this.#closed = true;
  }

  // Resolves when no registered task is running. After close() nothing new can start, so a
  // resolved promise stays true.
  whenIdle(): Promise<void> {
    if (this.#active === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
  }

  // Test seam: tests share one module instance across cases in a file.
  reopen(): void {
    this.#closed = false;
  }

  #wake(): void {
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

export const lifecycle = new Lifecycle();
