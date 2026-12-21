// Answers one ResolveRequest: the admitted pair's knowledge from the result cache or from Episteme, then the
// ResolveResponse for this request. An entity or a context pair that is not admitted never reaches Episteme, and each
// scope entity gets its own result (contract section 4). Grounding problems and Episteme failures are answers too
// (contract section 5); none of them is cached.
//
// A build is bounded three ways (contract section 11). A caller waits for it at most its own time budget and is then
// answered `unavailable` (`still-resolving`), but the build carries on in the background until its lifetime, when it
// is aborted with every Episteme call it holds or queues; a consistent result it reaches by then fills the cache. At
// most maxBuilds distinct builds run at once, background ones included, and a pair over that is answered `unavailable`
// at once. A build whose replies come from more than one graph load is built once more, then answered `unavailable`.
//
// A cached-ok request takes a cached answer or joins the build in flight. A fresh-required request reuses either only
// when one probe call, a lookup of the first box made after the request arrived, names the same graph load with a data
// date (contract section 10); otherwise it builds its own, and the probe is that build's first lookup. An undated
// probe confirms nothing, so that build answers `unavailable`. The probe takes its build's slot before it is made, so
// a burst of fresh-required requests is bounded by maxBuilds too, and the client bounds the Episteme calls that wait
// (UPSTREAM_BUSY); a request over either bound is answered `unavailable` (busy) at once.
import { type Flight, ResultCache } from "./cache.ts";
import type { Pair, ResolveRequest } from "./contract-request.ts";
import {
  answer,
  entitiesAnswer,
  type PairKnowledge,
  type ResolveResponse,
  type UnavailableReason,
  unavailableAnswer,
  withinCap,
} from "./contract-response.ts";
import { resourcesOf } from "./contract-tree.ts";
import { AdapterError, GroundingProblem, loggableCode, upstream } from "./errors.ts";
import { untilAborted } from "./limiter.ts";
import { GRAPH_CHANGED, GRAPH_UNCONFIRMED, type Probe, ReplacementService } from "./replacement-service.ts";
import type { EpistemeApi, GraphVersion } from "./types.ts";

export interface ResolverDeps {
  api: EpistemeApi;
  cacheTtlMs: number;
  now: () => Date;
  /** How long a caller waits for a build; then it is answered `unavailable` and the build carries on. */
  budgetMs: number;
  /** How long a build may run in all; then it is aborted with every Episteme call it holds or queues. */
  buildLifetimeMs: number;
  /** The most distinct builds in flight at once, background ones included. */
  maxBuilds: number;
  /** The decoded size cap of an answer, in bytes. */
  maxResponseBytes: number;
  log: (entry: Record<string, unknown>) => void;
}

export interface Resolution {
  body: ResolveResponse;
  /** HIT or MISS when the knowledge was found; "-" when there is none. */
  cache: "HIT" | "MISS" | "-";
}

/** What the resolver tracks about a build in flight. */
interface BuildMeta {
  /**
   * The dated graph version its current attempt reads, from its first reply, when that reply's graph version carries a
   * data date; unknown until then, and for good when it carries none, since such a build can only answer `unavailable`.
   * The build counts only when every later reply names the same load with the same date.
   */
  graph: DatedGraph | undefined;
}

/** A graph load with the data date its version carries: what a probe must match to join a build. */
interface DatedGraph {
  id: string;
  dataDate: string;
}

type BuildFlight = Flight<PairKnowledge, BuildMeta>;

const OVER_BUDGET = "OVER_BUDGET";
const OVER_LIFETIME = "OVER_LIFETIME";
const AT_CAPACITY = "AT_CAPACITY";
const BUILD_ENDED = "BUILD_ENDED";
/** One build, and one rebuild when the graph was reloaded during it. */
const BUILD_ATTEMPTS = 2;

export class Resolver {
  private readonly service: ReplacementService;
  private readonly cache: ResultCache<PairKnowledge, BuildMeta>;
  private readonly now: () => Date;
  private readonly budgetMs: number;
  private readonly buildLifetimeMs: number;
  private readonly maxBuilds: number;
  private readonly maxResponseBytes: number;
  private readonly validForSeconds: number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private running = 0;

  constructor(deps: ResolverDeps) {
    this.service = new ReplacementService({ api: deps.api });
    this.now = deps.now;
    this.cache = new ResultCache<PairKnowledge, BuildMeta>(deps.cacheTtlMs, 200, () => deps.now().getTime());
    this.budgetMs = deps.budgetMs;
    this.buildLifetimeMs = deps.buildLifetimeMs;
    this.maxBuilds = deps.maxBuilds;
    this.maxResponseBytes = deps.maxResponseBytes;
    this.validForSeconds = Math.floor(deps.cacheTtlMs / 1000);
    this.log = deps.log;
  }

  /**
   * The answer to one request. Every outcome's decoded body is within maxResponseBytes: `answer` cuts a grounded one
   * to fit, and the small grounding and unavailable answers are checked too; what still cannot fit is the fixed
   * response-too-large answer.
   */
  async resolve(request: ResolveRequest): Promise<Resolution> {
    const resolution = await this.outcome(request);
    if (resolution.body.issues?.[0]?.code === "response-too-large") {
      this.log({ level: "warn", msg: "answer over the response size cap even with no resources", requestId: request.identity.requestId });
    }
    return resolution;
  }

  private async outcome(request: ResolveRequest): Promise<Resolution> {
    const capped = (body: ResolveResponse) => withinCap(request, body, this.maxResponseBytes);
    const { pair } = request;
    // no pair this adapter grounds: nothing to look up
    if (!pair) return { body: capped(entitiesAnswer(request)), cache: "-" };

    // the caller's own budget, from when its request arrived: it bounds the probe and the wait for a build
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(upstream(OVER_BUDGET, `No answer within ${this.budgetMs} ms.`, 504)), this.budgetMs);
    // set once the caller waits on a build: a budget that runs out after that leaves the build carrying on
    const wait = { onBuild: false };
    try {
      const { value, hit } = await this.knowledge(pair, request, budget.signal, wait);
      // beside a scope entity or a context pair that was refused, the pair's knowledge is not sent: the answer is
      // neither ok nor partial
      if (request.entities.some((entity) => !entity.admitted) || request.contextRefusals.length > 0) {
        return { body: capped(entitiesAnswer(request)), cache: "-" };
      }
      const limits = { validForSeconds: this.validForSeconds, maxResponseBytes: this.maxResponseBytes };
      return { body: answer(request, pair, value, limits), cache: hit ? "HIT" : "MISS" };
    } catch (err) {
      if (err instanceof GroundingProblem) return { body: capped(entitiesAnswer(request, err)), cache: "-" };
      if (err instanceof AdapterError && err.status >= 500) {
        // the adapter's own code only, from the allowlist: an upstream message or code can quote what Episteme answered
        this.log({ level: "warn", msg: "knowledge plane unavailable", code: loggableCode(err.code), requestId: request.identity.requestId });
        return { body: capped(unavailableAnswer(request, reasonOf(err.code, wait.onBuild))), cache: "-" };
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The pair's knowledge for this request, and whether it came from the cache or a build already in flight. `wait`
   * notes when the caller starts waiting on a build, whether it started the build or joined it.
   */
  private async knowledge(
    pair: Pair,
    request: ResolveRequest,
    budget: AbortSignal,
    wait: { onBuild: boolean },
  ): Promise<{ value: PairKnowledge; hit: boolean }> {
    const [boxA, boxB] = pair.boxes;
    const key = `${boxA}|${boxB}`;
    const maxAgeMs = request.maxAgeSeconds * 1000;
    const awaitBuild = (build: Promise<PairKnowledge>): Promise<PairKnowledge> => {
      wait.onBuild = true;
      return untilAborted(build, budget);
    };

    if (!request.fresh) {
      const cached = this.cache.stored(key, maxAgeMs);
      if (cached) return { value: cached.value, hit: true };
      const pending = this.cache.pending(key);
      if (pending) return { value: await awaitBuild(pending.promise), hit: true };
      return { value: await awaitBuild(this.startBuild(key, boxA, boxB).promise), hit: false };
    }

    // fresh-required with nothing to reuse: build at once; its first-box lookup is the probe
    if (!this.cache.stored(key, maxAgeMs) && !this.cache.pending(key)) {
      return { value: await awaitBuild(this.startBuild(key, boxA, boxB).promise), hit: false };
    }

    // one probe call, after the request arrived, names the graph load Episteme has now. It may become the first lookup
    // of the request's own build, so it takes that build's slot first: over maxBuilds the request is answered busy at
    // once. A failed probe frees the slot and fails the request as its own build would.
    const free = this.takeSlot();
    let probe: Probe;
    try {
      probe = await untilAborted(this.service.probe(boxA, budget), budget);
    } catch (err) {
      free();
      throw err;
    }
    // only a dated graph version confirms anything; an undated one leaves the request to its own build, which answers
    // unavailable for it. A cached answer or a build in flight is reused only from the same load with the same date.
    const graph = dated(probe.graphVersion);
    if (graph) {
      const cached = this.cache.stored(key, maxAgeMs);
      if (cached && sameGraph({ id: cached.value.graphId, dataDate: cached.value.dataDate }, graph)) {
        free();
        return { value: cached.value, hit: true };
      }
      const pending = this.cache.pending(key);
      if (pending && sameGraph(pending.meta.graph, graph)) {
        free();
        return { value: await awaitBuild(pending.promise), hit: true };
      }
    }
    return { value: await awaitBuild(this.startBuild(key, boxA, boxB, probe, free).promise), hit: false };
  }

  /**
   * One of the maxBuilds slots, or AT_CAPACITY when none is free. The returned function frees it; freeing it again
   * does nothing.
   */
  private takeSlot(): () => void {
    if (this.running >= this.maxBuilds) {
      throw upstream(AT_CAPACITY, `${this.maxBuilds} builds are already in flight.`, 503);
    }
    this.running++;
    let slotHeld = true;
    return () => {
      if (!slotHeld) return;
      slotHeld = false;
      this.running--;
    };
  }

  /**
   * Starts a build as the pair's newest flight, with its own lifetime, in the slot its probe already holds or in a new
   * one when one more fits under maxBuilds. It holds its slot until its work stops or its lifetime runs out, whichever
   * is first, and fills the cache when it succeeds.
   */
  private startBuild(key: string, boxA: string, boxB: string, probe?: Probe, slot?: () => void): BuildFlight {
    const free = slot ?? this.takeSlot();
    const lifetime = new AbortController();
    const timer = setTimeout(() => {
      lifetime.abort(upstream(OVER_LIFETIME, `The build did not finish within ${this.buildLifetimeMs} ms.`, 504));
      free();
    }, this.buildLifetimeMs);
    timer.unref(); // only aborts work; it need not keep the process alive on its own
    const meta: BuildMeta = { graph: dated(probe?.graphVersion) };
    const work = (async () => {
      try {
        return await this.build(boxA, boxB, lifetime.signal, meta, probe);
      } finally {
        clearTimeout(timer);
        free();
        // a failed step can leave sibling calls running; they are of no use now
        if (!lifetime.signal.aborted) lifetime.abort(upstream(BUILD_ENDED, "The build has ended.", 500));
      }
    })();
    return this.cache.begin(key, () => work, meta);
  }

  private async build(boxA: string, boxB: string, signal: AbortSignal, meta: BuildMeta, probe: Probe | undefined): Promise<PairKnowledge> {
    for (let attempt = 1; ; attempt++) {
      // the probe is the first attempt's first lookup; a rebuild reads the graph afresh
      const first = attempt === 1 ? probe : undefined;
      meta.graph = dated(first?.graphVersion);
      let firstSeen = first !== undefined;
      const onGraphVersion = (graphVersion: GraphVersion | undefined) => {
        if (firstSeen) return;
        firstSeen = true;
        meta.graph = dated(graphVersion);
      };
      try {
        const facts = await this.service.load(boxA, boxB, signal, { probe: first, onGraphVersion });
        const { resources, unplaced, tooLong } = resourcesOf(facts);
        return { dataDate: facts.dataDate, graphId: facts.graphId, generatedAt: this.now().toISOString(), resources, unplaced, tooLong };
      } catch (err) {
        if (err instanceof AdapterError && err.code === GRAPH_CHANGED && attempt < BUILD_ATTEMPTS) {
          this.log({ level: "info", msg: "knowledge plane graph reloaded during a build; building once more", code: err.code });
          continue;
        }
        throw err;
      }
    }
  }
}

/** The graph load and its data date when its version carries one; otherwise it confirms nothing. */
function dated(graphVersion: GraphVersion | undefined): DatedGraph | undefined {
  const dataDate = graphVersion?.dataAsOf?.trim();
  return graphVersion && dataDate ? { id: graphVersion.id, dataDate } : undefined;
}

/** Whether a known dated graph version is the same load with the same data date as `graph`. */
function sameGraph(known: DatedGraph | undefined, graph: DatedGraph): boolean {
  return known?.id === graph.id && known.dataDate === graph.dataDate;
}

/**
 * Why an answer is `unavailable`, from the failure's code and whether the caller was waiting on a build when it came
 * (contract section 5). II MS opens its breaker for every pair at once on `kp-failed` (reason `failed`) and does not
 * count `still-resolving` (reason `resolving`), so each is given for its one cause only. Every other code, one added
 * later included, is a reason of `kp-unavailable`, so a new failure never earns that fast trip by default.
 */
function reasonOf(code: string, waitingOnBuild: boolean): UnavailableReason {
  // every try of an Episteme call failed with an outage sign: the client's retries confirmed the outage
  if (code === "UPSTREAM_UNAVAILABLE") return "failed";
  // a build the caller waits on carries on past its budget, so a retry can find it done; a probe is aborted with it
  if (code === OVER_BUDGET) return waitingOnBuild ? "resolving" : "timeout";
  if (code === OVER_LIFETIME || code === "UPSTREAM_TIMEOUT") return "timeout";
  // too many builds in flight, or too many Episteme calls already waiting in the client
  if (code === AT_CAPACITY || code === "UPSTREAM_BUSY") return "busy";
  if (code === GRAPH_CHANGED || code === GRAPH_UNCONFIRMED) return "graph";
  return "error";
}
