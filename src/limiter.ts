/** Resolves after `ms`, or rejects with the signal's reason as soon as it aborts. */
export function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The work's result, or the signal's reason as soon as it aborts. The work itself is not stopped by this. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {}); // its outcome no longer matters, and a late rejection must not go unhandled
    return Promise.reject(signal.reason);
  }
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

export interface QueueBound {
  /** The most calls that may wait for a slot at once. */
  maxQueued: number;
  /** The error a call over that bound is refused with, at once and without running. */
  full: () => Error;
}

/**
 * Caps how many calls run at once and how fast new ones start.
 * Episteme documents 2 graph calls at once and 10 requests per second per key.
 * A call whose signal aborts while it waits for a slot leaves the queue at once and never runs. With a queue bound, a
 * call that finds every slot taken and the queue full is refused at once and never runs.
 */
export class Limiter {
  private readonly maxConcurrent: number;
  private readonly minIntervalMs: number;
  private readonly bound: QueueBound | undefined;
  private active = 0;
  private nextStart = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrent: number, minIntervalMs: number, bound?: QueueBound) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new RangeError("maxConcurrent must be a whole number of at least 1");
    }
    if (bound && (!Number.isInteger(bound.maxQueued) || bound.maxQueued < 0)) {
      throw new RangeError("maxQueued must be a whole number of at least 0");
    }
    this.maxConcurrent = maxConcurrent;
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.bound = bound;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      this.release();
    }
  }

  /** Waits for a slot and the start interval. On an abort it holds no slot when it rejects. */
  private async acquire(signal: AbortSignal | undefined): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.maxConcurrent) {
      this.active++;
    } else if (this.bound && this.waiters.length >= this.bound.maxQueued) {
      throw this.bound.full();
    } else {
      // A finishing call hands its slot straight to us, so `active` stays as it is.
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          reject(signal?.reason);
        };
        const waiter = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiters.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    const now = Date.now();
    const startAt = Math.max(now, this.nextStart);
    this.nextStart = startAt + this.minIntervalMs;
    try {
      if (startAt > now) await sleepFor(startAt - now, signal);
    } catch (err) {
      this.release();
      throw err;
    }
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }
}
