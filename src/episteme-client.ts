import { DEFAULT_LIMITS } from "./config.ts";
import { AdapterError, upstream } from "./errors.ts";
import { Limiter, untilAborted } from "./limiter.ts";
import type { CallOptions, EpistemeApi, GraphVersion, NeighbourFilter, Relationship, Thing, Walk, WalkFilter } from "./types.ts";

export interface ClientOptions {
  /** e.g. https://host/api/v1/knowledge (no trailing slash needed) */
  baseUrl: string;
  ontologyId: string;
  apiKey: string;
  maxConcurrent?: number;
  /**
   * The most calls that may wait for a free slot at once; a call over it is refused at once with UPSTREAM_BUSY (503)
   * and never reaches Episteme.
   */
  maxQueued?: number;
  minIntervalMs?: number;
  timeoutMs?: number;
  /** The retries after a call's first try (default 3), for an outage sign or a 429. */
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface NeighboursPage {
  things: Thing[];
  relationships?: Relationship[];
  nextCursor: string | null;
}

interface RawReply {
  status: number;
  retryAfter: string | null;
  text: string;
}

const KP_ID = /^sha256:[0-9a-f]{8,128}$/;
const MAX_PAGES = 200;
/** The replies that are a sign of an outage: the gateway in front of Episteme got no answer from it. */
const OUTAGE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

export class EpistemeClient implements EpistemeApi {
  private readonly base: string;
  private readonly ontologyId: string;
  private readonly apiKey: string;
  private readonly limiter: Limiter;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ClientOptions) {
    this.base = options.baseUrl.replace(/\/+$/, "");
    this.ontologyId = options.ontologyId;
    this.apiKey = options.apiKey;
    this.limiter = new Limiter(options.maxConcurrent ?? 2, options.minIntervalMs ?? 100, {
      maxQueued: options.maxQueued ?? DEFAULT_LIMITS.maxQueued,
      full: () => upstream("UPSTREAM_BUSY", "Too many Episteme calls are already waiting; the call was not made.", 503),
    });
    this.timeoutMs = options.timeoutMs ?? 30_000;
    // 3 retries end a refused-connection outage about 3.5 s after the first try, well inside the caller's 9 s budget
    this.maxRetries = options.maxRetries ?? 3;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async findDeviceByName(name: string, options: CallOptions = {}): Promise<Thing | undefined> {
    const reply = await this.getJson<{ items: Thing[] }>(
      "/things",
      { class: "Device", name, metrics: "none" },
      options,
      true,
    );
    return reply.items[0];
  }

  async neighbours(kpId: string, filter: NeighbourFilter, options: CallOptions = {}): Promise<Thing[]> {
    return (await this.walk(kpId, { ...filter, depth: 1 }, options)).things;
  }

  /** Follows the paging cursor to the end and merges the pages. Intermediate things and edges come back too. */
  async walk(kpId: string, filter: WalkFilter, options: CallOptions = {}): Promise<Walk> {
    if (!KP_ID.test(kpId)) throw upstream("BAD_KPID", "Episteme returned an id in an unexpected format.");
    const things: Thing[] = [];
    const relationships: Relationship[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      options.signal?.throwIfAborted();
      const reply = await this.getJson<NeighboursPage>(
        `/things/${kpId}/neighbours`,
        { depth: String(filter.depth), class: filter.class, relationship: filter.relationship, limit: "500", cursor },
        options,
        true,
      );
      things.push(...reply.things);
      relationships.push(...(reply.relationships ?? []));
      if (!reply.nextCursor) return { things, relationships };
      cursor = reply.nextCursor;
    }
    throw upstream("TOO_MANY_PAGES", `More than ${MAX_PAGES} pages of neighbours; stopping.`);
  }

  async dataAsOf(options: CallOptions = {}): Promise<string | undefined> {
    const reply = await this.getJson<{ graph?: { dataAsOf?: string } }>("/freshness", {}, options, false);
    return reply.graph?.dataAsOf;
  }

  /**
   * One GET, with up to maxRetries retries of an outage sign or a 429; the waits stop with `signal`, the build's
   * lifetime or the probe's budget. When `graphReply` is set (a /things or neighbours reply), the reply's
   * `about.graphVersion` is reported through `onGraphVersion`, or `undefined` when it has none.
   *
   * An outage sign is a refused or broken connection, a 502, a 503 or a 504: Episteme, or the way to it, is down, and
   * a later try may find it back. When every try fails with one, in any mix, the call fails with UPSTREAM_UNAVAILABLE,
   * the only failure the resolver answers as a confirmed outage (`kp-failed`). A 429 is retried too, but it is no
   * outage: Episteme is up and throttling the key every replica shares. Not retried: a 500 or another 4xx (an error in
   * one reply, or the adapter's own fault), a reply that is not JSON, the limiter's refusal (UPSTREAM_BUSY), and a call
   * with no reply within timeoutMs, which is slow rather than down and whose second try could not end within the
   * caller's budget.
   */
  private async getJson<T>(
    path: string,
    params: Record<string, string | undefined>,
    options: CallOptions,
    graphReply: boolean,
  ): Promise<T> {
    const { signal } = options;
    const url = new URL(`${this.base}/ontologies/${encodeURIComponent(this.ontologyId)}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }

    // whether every try so far failed with an outage sign; a mix with any other fault is no proof of an outage
    let outageOnEveryTry = true;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const tried = await this.fetchOnce(url, signal).catch(connectionFailure);
      const reply = tried instanceof AdapterError ? undefined : tried;
      const outage = reply === undefined || OUTAGE_STATUSES.has(reply.status);
      outageOnEveryTry &&= outage;
      if ((outage || reply.status === 429) && attempt < this.maxRetries) {
        await untilAborted(this.sleep(retryDelayMs(reply?.retryAfter ?? null, attempt)), signal);
        continue;
      }
      // the retries confirmed the outage; a single try, with no retry allowed, confirms nothing and keeps its own code
      if (outage && outageOnEveryTry && attempt > 0) throw outageError(reply, attempt + 1);
      if (reply === undefined) throw tried;
      if (reply.status < 200 || reply.status >= 300) throw httpError(reply);
      let body: T;
      try {
        body = JSON.parse(reply.text) as T;
      } catch {
        throw upstream("UPSTREAM_BAD_JSON", "Episteme returned a reply that is not JSON.");
      }
      if (graphReply) options.onGraphVersion?.(graphVersionOf(body));
      return body;
    }
  }

  /** One HTTP call, inside the limiter, with the body read before the slot is released. */
  private async fetchOnce(url: URL, signal: AbortSignal | undefined): Promise<RawReply> {
    try {
      return await this.limiter.run(async () => {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        const res = await this.fetchImpl(url, {
          headers: { "X-API-Key": this.apiKey, Accept: "application/json" },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        return { status: res.status, retryAfter: res.headers.get("retry-after"), text: await res.text() };
      }, signal);
    } catch (err) {
      // The caller's abort is the caller's to report: hand back its reason unchanged.
      if (signal?.aborted) throw signal.reason;
      // The limiter's own refusal (UPSTREAM_BUSY) already says what happened: hand it back unchanged.
      if (err instanceof AdapterError) throw err;
      // Deliberately say nothing about the request headers: they hold the API key.
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw upstream("UPSTREAM_TIMEOUT", `Episteme did not answer within ${this.timeoutMs} ms.`, 504);
      }
      throw upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme.");
    }
  }
}

/** `about.graphVersion` of a reply, or undefined when it is missing or has no usable id. */
function graphVersionOf(body: unknown): GraphVersion | undefined {
  const about = (body as { about?: unknown } | null)?.about;
  const raw = (about as { graphVersion?: unknown } | null | undefined)?.graphVersion;
  if (typeof raw !== "object" || raw === null) return undefined;
  const { id, loadedAt, dataAsOf } = raw as Record<string, unknown>;
  if (typeof id !== "string" || id === "") return undefined;
  return {
    id,
    loadedAt: typeof loadedAt === "string" ? loadedAt : "",
    dataAsOf: typeof dataAsOf === "string" ? dataAsOf : undefined,
  };
}

function retryDelayMs(retryAfter: string | null, attempt: number): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  return Math.min(500 * 2 ** attempt, 8_000);
}

/**
 * The error of a reply that is not a success. It keeps only the HTTP status: no code, message, detail or title of
 * Episteme's reply reaches an error, so none can reach a log line or an answer.
 */
function httpError(reply: RawReply) {
  // The caller did nothing wrong when our key is refused, so that is reported as a gateway problem.
  const adapterCode =
    reply.status === 401 || reply.status === 403 ? "UPSTREAM_AUTH" : reply.status === 429 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_ERROR";
  return upstream(adapterCode, `Episteme answered HTTP ${reply.status}.`);
}

/**
 * A try's refused or broken connection (UPSTREAM_UNREACHABLE) as a value, so the call can retry it as an outage sign.
 * Any other failure of a try ends the call as it is: the caller's abort, the limiter's refusal and the call timeout.
 */
function connectionFailure(err: unknown): AdapterError {
  if (err instanceof AdapterError && err.code === "UPSTREAM_UNREACHABLE") return err;
  throw err;
}

/**
 * The error of a call whose every try failed with an outage sign. Like httpError, it keeps no more of the last reply
 * than its HTTP status.
 */
function outageError(last: RawReply | undefined, tries: number) {
  const lastTry = last === undefined ? "could not reach it" : `was answered HTTP ${last.status}`;
  return upstream("UPSTREAM_UNAVAILABLE", `Episteme was unavailable on all ${tries} tries; the last ${lastTry}.`);
}
