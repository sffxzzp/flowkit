/**
 * Serializes (or limits) executions for one workflow. Events that arrive while
 * every slot is busy wait in FIFO order; once `maxQueue` is exceeded the
 * newest event is rejected instead of silently piling up in memory.
 */
interface Waiting {
  start: () => void;
  at: number;
}

export class WorkflowQueue {
  concurrency: number;
  maxQueue: number;
  active = 0;
  rejected = 0;
  waiting: Waiting[] = [];

  constructor(concurrency: number, maxQueue: number) {
    this.concurrency = Math.max(1, concurrency);
    this.maxQueue = Math.max(0, maxQueue);
  }

  get pending(): number {
    return this.waiting.length;
  }

  /** Milliseconds the oldest waiting event has been queued, or 0. */
  get oldestWaitMs(): number {
    const first = this.waiting[0];
    return first ? Math.max(0, Date.now() - first.at) : 0;
  }

  canAccept(): boolean {
    return this.active < this.concurrency || this.waiting.length < this.maxQueue;
  }

  reject(): void {
    this.rejected += 1;
  }

  /** Caller must check `canAccept()` first. */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.active += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1;
            const next = this.waiting.shift();
            if (next) next.start();
          });
      };

      if (this.active < this.concurrency) start();
      else this.waiting.push({ start, at: Date.now() });
    });
  }

  snapshot(): {
    active: number;
    pending: number;
    rejected: number;
    oldestWaitMs: number;
    concurrency: number;
    maxQueue: number;
  } {
    return {
      active: this.active,
      pending: this.pending,
      rejected: this.rejected,
      oldestWaitMs: this.oldestWaitMs,
      concurrency: this.concurrency,
      maxQueue: this.maxQueue,
    };
  }
}
