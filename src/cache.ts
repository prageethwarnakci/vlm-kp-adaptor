interface Entry<T> {
  value: T;
  storedAt: number;
  expiresAt: number;
  /** The order the build that made it started in. */
  build: number;
}

/** A build in flight for one key. `meta` is what its owner records about it while it runs. */
export interface Flight<T, M = undefined> {
  promise: Promise<T>;
  build: number;
  meta: M;
}

export interface CacheResult<T> {
  value: T;
  hit: boolean;
}

export interface Freshness {
  /** Skip any stored answer and any build already running, and build again. */
  fresh?: boolean;
  /** Use a stored answer only up to this age, in milliseconds, and never past the TTL. */
  maxAgeMs?: number;
}

/**
 * Small in-memory cache with request coalescing. An answer takes many Episteme calls to build and the data behind it
 * is a daily snapshot, so repeats are served from memory and two callers asking for the same pair at once share one
 * build. A build that is started stores its own value when it succeeds, whether or not anyone still waits for it, so a
 * build that outlives its callers still fills the cache. A `fresh` caller of `get` never shares a build that started
 * before it asked: it starts its own, which later callers then share. An answer never replaces one from a build that
 * started later. Failures are never cached.
 */
export class ResultCache<T, M = undefined> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Flight<T, M>>();
  private builds = 0;

  constructor(ttlMs: number, maxEntries = 200, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  /** The stored value, when it is within the TTL and at most `maxAgeMs` old. */
  stored(key: string, maxAgeMs = Infinity): { value: T } | undefined {
    const cached = this.entries.get(key);
    const now = this.now();
    if (cached && cached.expiresAt > now && now - cached.storedAt <= maxAgeMs) return { value: cached.value };
    return undefined;
  }

  /** The newest build in flight for the key. */
  pending(key: string): Flight<T, M> | undefined {
    return this.inflight.get(key);
  }

  /**
   * Starts a build as the key's newest flight. `load` is called at once. Its value is stored when it succeeds; the
   * flight is dropped when it settles. A failure is the waiters' to handle and is never left unhandled here.
   */
  begin(key: string, load: () => Promise<T>, meta: M): Flight<T, M> {
    const flight: Flight<T, M> = { promise: load(), build: ++this.builds, meta };
    this.inflight.set(key, flight);
    const settled = () => {
      if (this.inflight.get(key) === flight) this.inflight.delete(key);
    };
    flight.promise.then(
      (value) => {
        if (this.ttlMs > 0) this.store(key, value, flight.build);
        settled();
      },
      settled,
    );
    return flight;
  }

  async get(key: string, load: () => Promise<T>, freshness: Freshness = {}, meta?: M): Promise<CacheResult<T>> {
    const cached = freshness.fresh ? undefined : this.stored(key, freshness.maxAgeMs);
    if (cached) return { value: cached.value, hit: true };

    const pending = freshness.fresh ? undefined : this.pending(key);
    if (pending) return { value: await pending.promise, hit: true };

    const flight = this.begin(key, load, meta as M);
    return { value: await flight.promise, hit: false };
  }

  private store(key: string, value: T, build: number): void {
    const existing = this.entries.get(key);
    if (existing && existing.build > build) return;
    const now = this.now();
    this.entries.delete(key);
    this.entries.set(key, { value, storedAt: now, expiresAt: now + this.ttlMs, build });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
