/**
 * Serializes (or limits) executions for one workflow. Events that arrive while
 * every slot is busy wait in FIFO order; once `maxQueue` is exceeded the
 * newest event is rejected instead of silently piling up in memory.
 */
export class WorkflowQueue {
  concurrency: number;
  maxQueue: number;
  active = 0;
  waiting: Array<() => void> = [];

  constructor(concurrency: number, maxQueue: number) {
    this.concurrency = Math.max(1, concurrency);
    this.maxQueue = Math.max(0, maxQueue);
  }

  get pending(): number {
    return this.waiting.length;
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> | null {
    if (this.waiting.length >= this.maxQueue) return null;

    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.active += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1;
            const next = this.waiting.shift();
            if (next) next();
          });
      };

      if (this.active < this.concurrency) start();
      else this.waiting.push(start);
    });
  }
}
