// Failure injection for the context path (issue 14; design section 7, test 7: T7 evidence). A request that carries the
// intent's `context` uses today's resolver unchanged: the 9 s budget, one build with a 30 s lifetime that outlives its
// caller and fills the cache, one probe for fresh-required, the build slots and the cache (PRD, The context path; AD-24
// to AD-30). These tests break Episteme in every way the adapter must survive and require, for every answer, HTTP 200
// (never a 500), the response schema and the rules of the platform harness that assertAnswer checks in process (a partial
// check, see schemaProblems in context-helpers.ts), and that no failure is cached. The platform harness itself, the full
// check, runs opt-in (IM_INTENT_DIR, scripts/check-contract.sh) on every distinct request and answer of both layers
// below: each is recorded as it is produced, and the last describe of this file runs the harness once on them.
//
// Two layers, both over the real server:
//   1. A fault at each step of a build. The real EpistemeClient runs over a scripted fetch that serves the in-memory
//      Episteme, so a 429 or a 503 is retried by the client exactly as in production (its waits are recorded, never
//      slept), a timeout and a reply that is not JSON become the adapter's own errors, and a reply with no graph version
//      or a graph reload during the build is caught by the graph check. Each fault hits request 1, 2, ... of the build
//      in turn, for a scope request (the control, which the context path must not change), a context alone, scope and
//      context naming the pair, and a scope term beside the context pair.
//   2. II MS's three attempts on a virtual clock. node:test's mock timers stand in for setTimeout, so the adapter's
//      9 s budget and 30 s build lifetime run at their real values and the back-offs of RESIL-08 (0.5 s, then 1 s, no
//      jitter) are exact, while nothing ever sleeps: the test advances the clock to the next event. A build cut off at the
//      budget, a retry that joins it, a build that fails or never ends, a second instance sharing the fake Episteme and a
//      restart are scripted against the rows of the design's table (section 4). The binding's timeout is 10 s, the point
//      after which II MS counts a call as slow.
//
// What is not tested here: an Episteme reply that is well-formed JSON of the wrong shape still gives HTTP 500 (PRD gap
// 11, AD-22), so "none may be 500" is asserted only for replies that cannot be parsed or are not tied to one graph.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { EpistemeClient } from "../src/episteme-client.ts";
import { upstream as upstreamError } from "../src/errors.ts";
import type { CallOptions, EpistemeApi, GraphVersion, NeighbourFilter, Thing, Walk, WalkFilter } from "../src/types.ts";
import {
  isHarnessDateTime,
  locationEntity,
  okBody,
  pairEntity,
  postResolve,
  type Reply,
  resolveRequest,
  type ResolveResponseBody,
  type RunningAdapter,
  startAdapter,
} from "./contract-helpers.ts";
import { assertPassesHarness, type Capture, HARNESS_SKIP, INTENT_DIR, judge } from "./conformance-harness.ts";
import {
  ASR,
  ask,
  type Asked,
  assertAnswer,
  brokenAnswers,
  type ContextRequestBody,
  contextOnly,
  contextRequest,
  DATE_TIME_SAMPLES,
  NOW,
  type Pair,
  pairsContext,
  schemaProblems,
  SPE,
  type Tracked,
  tracked,
  turn,
  twoSites,
  withDateTime,
  xCacheOf,
} from "./context-helpers.ts";
import { labelOf, serve } from "./episteme-http.ts";
import { DEFAULT_GRAPH, FakeApi } from "./helpers.ts";

// ---------------------------------------------------------------------------------------------------------------
// The answers a fault may produce
// ---------------------------------------------------------------------------------------------------------------

/**
 * The fixed texts of an `unavailable` answer, by reason (src/contract-response.ts). Issue 24 adds `failed` (every try of an
 * Episteme call failed with an outage cause, issue code `kp-failed`) and `resolving` (the budget ran out while the caller
 * waited on a build that carries on, issue code `still-resolving`); `timeout` is now the text of a call with no reply in 8 s,
 * of a fresh-required probe cut off by the budget and of a joined build that reached its lifetime, all `kp-unavailable`.
 */
const REASON = {
  error: /could not be reached or did not answer properly/,
  timeout: /did not answer within the time budget/,
  graph: /one dated graph version/,
  failed: /^The knowledge plane is unavailable: its calls still failed after the adapter's retries\.$/,
  resolving: /^The answer is still being built; try again in a few seconds\.$/,
};

/** The one issue code of each reason: only the two named causes get a code of their own, every other reason is `kp-unavailable`. */
const CODE_OF = new Map<RegExp, string>([
  [REASON.error, "kp-unavailable"],
  [REASON.timeout, "kp-unavailable"],
  [REASON.graph, "kp-unavailable"],
  [REASON.failed, "kp-failed"],
  [REASON.resolving, "still-resolving"],
]);

/** The codes an `unavailable` answer may carry, one at a time (issue 24; `response-too-large` keeps its own code). */
const UNAVAILABLE_CODES = ["kp-failed", "still-resolving", "kp-unavailable", "response-too-large"];

/** Every `unavailable` answer holds exactly one issue, whose code is one of the four: no answer carries both new codes. */
function assertOneIssueCode(body: ResolveResponseBody, label: string): void {
  if (body.status !== "unavailable") return;
  assert.equal(body.issues?.length, 1, `${label}: an unavailable answer holds exactly one issue, ${JSON.stringify(body.issues)}`);
  assert.ok(UNAVAILABLE_CODES.includes(String(body.issues?.[0]?.code)), `${label}: issue code ${String(body.issues?.[0]?.code)}`);
}

/** What Episteme's own error replies say; no log line or answer may carry any of it. */
const UPSTREAM_TEXT = ["ZZFAULT-CODE-Q7X", "ZZFAULT-DETAIL-Q7X", "ZZFAULT-TITLE-Q7X"];
const KEY = "kpi_fault_injection_key_Q7X";

/** Three graph loads: the default one and two reloads, each a day later. */
const G2: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-000000001211", loadedAt: "2026-12-11T02:41:10Z", dataAsOf: "2026-12-11" };
const G3: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-000000001212", loadedAt: "2026-12-12T02:41:10Z", dataAsOf: "2026-12-12" };

type Mode = "cached-ok" | "fresh-required";

interface Variant {
  name: string;
  request: (id: string, mode?: Mode) => ContextRequestBody;
  /** What a clean answer is: its status, its entity results as `ref:resolution`, and whether it carries knowledge. */
  clean: { status: "ok" | "needs-enrichment"; entities: string[]; knowledge: boolean };
}

/** The four requests every fault is tried with, all naming `pair`. */
function variants(pair: Pair): { control: Variant; contextAlone: Variant; both: Variant; term: Variant; all: Variant[] } {
  const options = (id: string, mode: Mode = "cached-ok") => ({ requestId: id, correlationId: `corr-${id}`, mode });
  const control: Variant = {
    name: "a scope request (the control: the context path changes nothing for it)",
    request: (id, mode) => resolveRequest(pair, options(id, mode)),
    clean: { status: "ok", entities: ["s1:resolved"], knowledge: true },
  };
  const contextAlone: Variant = {
    name: "a context alone",
    request: (id, mode) => contextOnly([pair], options(id, mode)),
    clean: { status: "ok", entities: [], knowledge: true },
  };
  const both: Variant = {
    name: "scope and context naming the same pair",
    request: (id, mode) => contextRequest(pairsContext(pair), { ...options(id, mode), entities: [pairEntity("s1", pair)] }),
    clean: { status: "ok", entities: ["s1:resolved"], knowledge: true },
  };
  const term: Variant = {
    name: "a scope term beside the context pair (the pair is built and its knowledge withheld)",
    request: (id, mode) => contextRequest(pairsContext(pair), { ...options(id, mode), entities: [locationEntity("e1")] }),
    clean: { status: "needs-enrichment", entities: ["e1:needs-enrichment"], knowledge: false },
  };
  return { control, contextAlone, both, term, all: [control, contextAlone, both, term] };
}

/** Which layer produced an answer: a fault at a step of a build (layer 1), or one of II MS's attempts on the virtual clock (layer 2). */
type Layer = "fault" | "attempt";

interface Recorded extends Capture {
  layer: Layer;
  status: string;
}

/**
 * Every distinct request and answer the scenarios produce, kept for the platform harness (opt-in; nothing is recorded
 * without IM_INTENT_DIR). Two exchanges are the same when they come from the same layer and differ in nothing but the
 * request's own ids, which the answer echoes: a fault at step 3 and a fault at step 9 give one `unavailable` answer, a
 * retried 429 gives the clean answer. Anything else is distinct: another request form, status, reason, knowledge, graph
 * or `generatedAt` (the virtual clock's) is recorded once more.
 */
const recorded = new Map<string, Recorded>();

function record(layer: Layer, request: ContextRequestBody, reply: Reply): void {
  if (INTENT_DIR === undefined) return;
  const { requestId: _askedId, correlationId: _askedCorrelation, ...asked } = request;
  const { requestId: _answerId, correlationId: _answerCorrelation, ...answer } = JSON.parse(reply.text) as Record<string, unknown>;
  const key = createHash("sha256").update(JSON.stringify([layer, asked, answer])).digest("hex");
  if (recorded.has(key)) return;
  const status = String(answer.status);
  const name = `fi-${String(recorded.size + 1).padStart(3, "0")}-${layer}-${status.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  recorded.set(key, { name, request, response: reply.text, layer, status });
}

/** One request to a running adapter; the answer must be HTTP 200 (never a 500) with a JSON body. */
async function exchange(s: RunningAdapter, api: FakeApi, request: ContextRequestBody): Promise<Asked> {
  const reply = await postResolve(s.base, request);
  const body = okBody(reply);
  assertOneIssueCode(body, "a fault answer");
  record("fault", request, reply);
  return { reply, logs: s.logs, api, request, body };
}

/**
 * An `unavailable` answer: the harness's rules, one fixed issue with this reason's text and its code (`kp-failed` for
 * `failed`, `still-resolving` for `resolving`, `kp-unavailable` for every other reason), no entity results.
 */
function assertUnavailable(answer: Asked, reason: RegExp, label: string): void {
  assertAnswer(answer);
  const { body } = answer;
  const code = CODE_OF.get(reason);
  assert.ok(code !== undefined, `${label}: a reason of the REASON table`);
  assert.equal(body.status, "unavailable", `${label}: status ${String(body.status)}, issues ${JSON.stringify(body.issues)}`);
  assert.equal(body.issues?.length, 1, `${label}: one issue, ${JSON.stringify(body.issues)}`);
  const [issue] = body.issues ?? [];
  assert.equal(issue?.code, code, `${label}: issue code`);
  assert.equal(issue?.ref, undefined, `${label}: the issue has no ref`);
  assert.match(String(issue?.message), reason, `${label}: the reason`);
  assert.equal(Object.hasOwn(body, "entities"), false, `${label}: an unavailable answer has no entity results`);
}

const entitySummary = (entity: { ref?: string | undefined; resolution?: string | undefined }): string => `${String(entity.ref)}:${String(entity.resolution)}`;

/**
 * The answer a clean build gives this variant: its status, its entity results, knowledge with X-Cache `cache` when the
 * variant carries knowledge, and none otherwise; and Episteme was asked, so the pair of a context was built.
 */
function assertClean(answer: Asked, variant: Variant, cache: "MISS" | "HIT", label: string): void {
  assertAnswer(answer);
  const { body } = answer;
  assert.equal(body.status, variant.clean.status, `${label}: status ${String(body.status)}, issues ${JSON.stringify(body.issues)}`);
  assert.deepEqual((body.entities ?? []).map(entitySummary), variant.clean.entities, `${label}: entity results`);
  assert.equal(xCacheOf(answer), variant.clean.knowledge ? cache : undefined, `${label}: X-Cache`);
  assert.equal(body.knowledge !== undefined, variant.clean.knowledge, `${label}: knowledge`);
  assert.ok(answer.api.calls.length > 0, `${label}: Episteme was never asked, so the pair was not built`);
}

/** The one warning an unavailable answer logs for its request: the adapter's own code, and no text of Episteme's. */
function assertOneFailureLogged(answer: Asked, code: string, label: string): void {
  const failures = answer.logs.filter((entry) => entry.msg === "knowledge plane unavailable" && entry.requestId === answer.body.requestId);
  assert.equal(failures.length, 1, `${label}: one failure logged, ${JSON.stringify(answer.logs)}`);
  assert.equal(failures[0]?.code, code, `${label}: the failure is logged with the adapter's code`);
}

function assertNoUpstreamText(answer: Asked, label: string): void {
  const everything = JSON.stringify([answer.reply.text, answer.logs]);
  for (const text of [...UPSTREAM_TEXT, KEY]) assert.ok(!everything.includes(text), `${label}: ${text} reached a log line or the answer`);
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 1: the real client over a scripted fetch, with one fault at one step
// ---------------------------------------------------------------------------------------------------------------

type ResponseFault = "429" | "503" | "502" | "504" | "refused" | "503-then-500" | "timeout" | "not-json" | "truncated" | "no-graph";
/** The fault one try gets: `503-then-500` is a 503 on the first try that meets it and a 500 on every later one. */
type TryFault = Exclude<ResponseFault, "503-then-500"> | "500";

/** The faults of one run: which request of the build gets which one, and which graph loads arrive and when. */
class Plan {
  /** Every request the client sent, by label, retries included: its length is the number of the latest one. */
  readonly sent: string[] = [];
  fault: { kind: ResponseFault; at: number; repeats: boolean } | undefined;
  reloads: Array<{ at: number; graph: GraphVersion }> = [];
  private stuck: string | undefined;
  private hits = 0;

  /** Notes the request and says which fault it gets, and which graph is loaded just before it is answered. */
  take(label: string): { kind: TryFault | undefined; reload: GraphVersion | undefined } {
    this.sent.push(label);
    const n = this.sent.length;
    const reload = this.reloads.find((r) => r.at === n)?.graph;
    const fault = this.fault;
    if (fault && n === fault.at) this.stuck = label;
    const hit = fault !== undefined && (n === fault.at || (fault.repeats && label === this.stuck));
    if (fault === undefined || !hit) return { kind: undefined, reload };
    this.hits++;
    return { kind: fault.kind === "503-then-500" ? (this.hits === 1 ? "503" : "500") : fault.kind, reload };
  }

  clear(): void {
    this.fault = undefined;
    this.reloads = [];
    this.stuck = undefined;
    this.hits = 0;
  }
}

/** The in-memory Episteme behind the HTTP shape of the real API: test/episteme-http.ts. */

const MAX_RETRIES = 2;

/** The real client over a fetch that serves `api` and applies the plan. Its waits are recorded and never slept. */
function overHttp(api: FakeApi, plan: Plan): { client: EpistemeClient; sleeps: number[] } {
  const sleeps: number[] = [];
  const faultBody = JSON.stringify({ code: UPSTREAM_TEXT[0], detail: UPSTREAM_TEXT[1], title: UPSTREAM_TEXT[2] });
  const fetchImpl = (async (input: URL | string) => {
    const url = new URL(String(input));
    const { kind, reload } = plan.take(labelOf(url));
    if (reload) api.reload(reload);
    switch (kind) {
      case "timeout":
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      case "429":
        return new Response(faultBody, { status: 429, headers: { "retry-after": "1" } });
      case "503":
        return new Response(faultBody, { status: 503 });
      case "502":
        return new Response(faultBody, { status: 502 });
      case "504":
        return new Response(faultBody, { status: 504 });
      case "500":
        return new Response(faultBody, { status: 500 });
      case "refused":
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ECONNREFUSED 10.0.0.1:443 ${KEY}`), { code: "ECONNREFUSED" }) });
      case "not-json":
        return new Response(`<html>${String(UPSTREAM_TEXT[0])}</html>`, { status: 200 });
      case "truncated": {
        const whole = await (await serve(api, url, true)).text();
        return new Response(whole.slice(0, Math.max(1, Math.floor(whole.length / 2))), { status: 200 });
      }
      default:
        return serve(api, url, kind !== "no-graph");
    }
  }) as typeof fetch;
  const client = new EpistemeClient({
    baseUrl: "https://episteme.example/api/v1/knowledge",
    ontologyId: "1000053",
    apiKey: KEY,
    minIntervalMs: 0,
    maxRetries: MAX_RETRIES,
    fetchImpl,
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { client, sleeps };
}

interface Run {
  api: FakeApi;
  s: RunningAdapter;
  sleeps: number[];
}

/** A fresh adapter over the real client and a fresh fake Episteme (both sites), for one run of the plan. */
async function withAdapter<T>(plan: Plan, body: (run: Run) => Promise<T>): Promise<T> {
  const api = twoSites();
  const { client, sleeps } = overHttp(api, plan);
  const s = await startAdapter({ api: client, now: () => NOW });
  try {
    return await body({ api, s, sleeps });
  } finally {
    await s.close();
  }
}

const stepCache = new Map<string, Promise<string[]>>();

/** The requests of one clean build of the pair, in the order the client sends them: the steps a fault is injected at. */
function stepsOf(pair: Pair): Promise<string[]> {
  const key = pair.join("|");
  let steps = stepCache.get(key);
  if (!steps) {
    const plan = new Plan();
    steps = withAdapter(plan, async ({ api, s }) => {
      const answer = await exchange(s, api, resolveRequest(pair, { mode: "cached-ok" }));
      assert.equal(answer.body.status, "ok", `a clean build of ${pair.join(" and ")}: ${JSON.stringify(answer.body.issues)}`);
      assert.ok(plan.sent.length >= 8, "a build has many steps");
      return [...plan.sent];
    });
    stepCache.set(key, steps);
  }
  return steps;
}

interface Failure {
  name: string;
  fault: ResponseFault;
  reason: RegExp;
  /** The adapter code the failure is logged with. */
  code: string;
  /** The waits the client made before it gave up. */
  sleeps: number[];
}

/**
 * Faults that fail the build whatever the step: 429 and the outage signs (a refused connection, 502, 503 and 504) are
 * retried until the client gives up (issue 24). A call whose every try failed with an outage sign is `kp-failed`, logged
 * as UPSTREAM_UNAVAILABLE; a 429 on every try, a 503 then a 500 and everything else stay `kp-unavailable`.
 */
const FAILURES: Failure[] = [
  { name: "429 on every try", fault: "429", reason: REASON.error, code: "UPSTREAM_RATE_LIMITED", sleeps: [1_000, 1_000] },
  { name: "503 on every try", fault: "503", reason: REASON.failed, code: "UPSTREAM_UNAVAILABLE", sleeps: [500, 1_000] },
  { name: "a refused connection on every try", fault: "refused", reason: REASON.failed, code: "UPSTREAM_UNAVAILABLE", sleeps: [500, 1_000] },
  { name: "502 on every try", fault: "502", reason: REASON.failed, code: "UPSTREAM_UNAVAILABLE", sleeps: [500, 1_000] },
  { name: "504 on every try", fault: "504", reason: REASON.failed, code: "UPSTREAM_UNAVAILABLE", sleeps: [500, 1_000] },
  { name: "a 503, then a 500 (mixed evidence)", fault: "503-then-500", reason: REASON.error, code: "UPSTREAM_ERROR", sleeps: [500] },
  { name: "a timeout", fault: "timeout", reason: REASON.timeout, code: "UPSTREAM_TIMEOUT", sleeps: [] },
  { name: "a reply that is not JSON", fault: "not-json", reason: REASON.error, code: "UPSTREAM_BAD_JSON", sleeps: [] },
  { name: "a reply cut off in the middle", fault: "truncated", reason: REASON.error, code: "UPSTREAM_BAD_JSON", sleeps: [] },
  { name: "a reply with no graph version", fault: "no-graph", reason: REASON.graph, code: "GRAPH_UNCONFIRMED", sleeps: [] },
];

/**
 * The fault at request 1, 2, ... of the build in turn: the answer is `unavailable` with the fixed reason, the failure is
 * logged once with the adapter's code and none of Episteme's text, and nothing is cached: the next request builds
 * again and is answered, and the one after that is answered from the cache.
 */
async function failAtEveryStep(variant: Variant, pair: Pair, failure: Failure): Promise<void> {
  const steps = await stepsOf(pair);
  for (const [i, step] of steps.entries()) {
    const at = i + 1;
    const where = `${variant.name}: ${failure.name} at request ${at} of ${steps.length} (${step})`;
    const plan = new Plan();
    plan.fault = { kind: failure.fault, at, repeats: true };
    await withAdapter(plan, async ({ api, s, sleeps }) => {
      const first = await exchange(s, api, variant.request("req-fi-1"));
      assertUnavailable(first, failure.reason, where);
      assertOneFailureLogged(first, failure.code, where);
      assertNoUpstreamText(first, where);
      assert.deepEqual(sleeps, failure.sleeps, `${where}: the client's waits before it gave up`);

      const afterFailure = api.calls.length;
      plan.clear();
      const second = await exchange(s, api, variant.request("req-fi-2"));
      assertClean(second, variant, "MISS", `${where}: the next request`);
      assert.ok(api.calls.length > afterFailure, `${where}: the next request made no Episteme call, so the failure was kept`);

      const afterBuild = api.calls.length;
      const third = await exchange(s, api, variant.request("req-fi-3"));
      assertClean(third, variant, "HIT", `${where}: the request after`);
      assert.equal(api.calls.length, afterBuild, `${where}: the third request asked Episteme again`);
    });
  }
}

/**
 * A single 429, 503 or refused connection at any step: the client retries it and the answer is the clean answer, byte for
 * byte, never `kp-failed` (issue 24: a recovery on a later try gives the normal answer).
 */
async function retriedAtEveryStep(variant: Variant, pair: Pair, kind: "429" | "503" | "refused"): Promise<void> {
  const steps = await stepsOf(pair);
  const clean = await withAdapter(new Plan(), ({ api, s }) => exchange(s, api, variant.request("req-fi-1")));
  assertClean(clean, variant, "MISS", `${variant.name}: a clean run`);
  for (const [i, step] of steps.entries()) {
    const where = `${variant.name}: one ${kind} at request ${i + 1} of ${steps.length} (${step})`;
    const plan = new Plan();
    plan.fault = { kind, at: i + 1, repeats: false };
    await withAdapter(plan, async ({ api, s, sleeps }) => {
      const answer = await exchange(s, api, variant.request("req-fi-1"));
      assertClean(answer, variant, "MISS", where);
      assert.deepEqual(answer.body, clean.body, `${where}: the retry shows in the answer`);
      assert.deepEqual(sleeps, kind === "429" ? [1_000] : [500], `${where}: the client waited as the reply said, once`);
      assert.deepEqual(
        (answer.body.issues ?? []).filter((issue) => UNAVAILABLE_CODES.includes(String(issue.code))),
        [],
        `${where}: a recovery on a later try is the normal answer, never kp-failed or any unavailable code`,
      );
      assert.equal(plan.sent.length, steps.length + 1, `${where}: exactly one more request, the retry`);
    });
  }
}

/** One graph reload before request 1, 2, ... of the build: the build is made again and the answer is on the new graph. */
async function reloadedAtEveryStep(variant: Variant, pair: Pair): Promise<void> {
  const steps = await stepsOf(pair);
  for (const [i, step] of steps.entries()) {
    const at = i + 1;
    const where = `${variant.name}: a graph reload before request ${at} of ${steps.length} (${step})`;
    const plan = new Plan();
    plan.reloads = [{ at, graph: G2 }];
    await withAdapter(plan, async ({ api, s }) => {
      const answer = await exchange(s, api, variant.request("req-fi-1"));
      assertClean(answer, variant, "MISS", where);
      if (variant.clean.knowledge) assert.equal(answer.body.kpVersion?.version, G2.dataAsOf, `${where}: the answer is from the new graph`);
      const loads = new Set(api.log.map((call) => call.graphId));
      assert.equal(loads.size, at === 1 ? 1 : 2, `${where}: a reload before the first reply changes nothing; a later one mixes two loads`);
      assert.equal(plan.sent.length, at === 1 ? steps.length : 2 * steps.length, `${where}: a mixed build is made once more, a consistent one is not`);

      const after = api.calls.length;
      const again = await exchange(s, api, variant.request("req-fi-2"));
      assertClean(again, variant, "HIT", `${where}: the next request`);
      if (variant.clean.knowledge) assert.equal(again.body.kpVersion?.version, G2.dataAsOf, `${where}: the stored answer is the rebuilt one`);
      assert.equal(api.calls.length, after, `${where}: the next request asked Episteme again`);
    });
  }
}

/** Two reloads, one during the build and one during the rebuild: unavailable (graph), nothing cached, then built from one graph. */
async function reloadedTwice(variant: Variant, pair: Pair): Promise<void> {
  const steps = await stepsOf(pair);
  for (const [i, step] of steps.entries()) {
    if (i === 0) continue; // a reload before the first reply changes nothing: every reply names the new load
    const at = i + 1;
    const where = `${variant.name}: graph reloads before request ${at} and during the rebuild (${step})`;
    const plan = new Plan();
    plan.reloads = [
      { at, graph: G2 },
      { at: steps.length + 3, graph: G3 },
    ];
    await withAdapter(plan, async ({ api, s }) => {
      const first = await exchange(s, api, variant.request("req-fi-1"));
      assertUnavailable(first, REASON.graph, where);
      assertOneFailureLogged(first, "GRAPH_CHANGED", where);
      assertNoUpstreamText(first, where);

      plan.clear(); // the graph now loaded is G3, so the next build reads one graph
      const after = api.calls.length;
      const second = await exchange(s, api, variant.request("req-fi-2"));
      assertClean(second, variant, "MISS", `${where}: the next request`);
      if (variant.clean.knowledge) assert.equal(second.body.kpVersion?.version, G3.dataAsOf, `${where}: the next answer is from the graph now loaded`);
      assert.ok(api.calls.length > after, `${where}: the next request made no Episteme call, so the failure was kept`);
    });
  }
}

/**
 * A fresh-required request over a warm cache spends its first call on a probe, a lookup of the first box, before it
 * reuses anything. A fault on that one call fails the request as a build would: unavailable, with nothing lost, so the
 * stored answer is still there and the next fresh-required request is confirmed by one probe call and answered from it.
 */
async function probeFails(variant: Variant, pair: Pair, failure: Failure): Promise<void> {
  const steps = await stepsOf(pair);
  const where = `${variant.name}: ${failure.name} on the probe of a fresh-required request`;
  const plan = new Plan();
  await withAdapter(plan, async ({ api, s, sleeps }) => {
    const warm = await exchange(s, api, variant.request("req-fi-1", "cached-ok"));
    assertClean(warm, variant, "MISS", `${where}: the warm-up`);
    assert.equal(plan.sent.length, steps.length, `${where}: the warm-up was a whole build`);

    plan.fault = { kind: failure.fault, at: steps.length + 1, repeats: true };
    const probed = await exchange(s, api, variant.request("req-fi-2", "fresh-required"));
    assertUnavailable(probed, failure.reason, where);
    assertOneFailureLogged(probed, failure.code, where);
    assertNoUpstreamText(probed, where);
    assert.deepEqual(sleeps, failure.sleeps, `${where}: the client's waits before it gave up`);

    plan.clear();
    const before = api.calls.length;
    const again = await exchange(s, api, variant.request("req-fi-3", "fresh-required"));
    assertClean(again, variant, "HIT", `${where}: the next request`);
    assert.equal(api.calls.length, before + 1, `${where}: one probe call confirms the stored answer, and no build is made`);
  });
}

describe("a fault at each step of the build: an answer every time, never a 500, and no failure cached", () => {
  const spe = variants(SPE);
  for (const variant of spe.all) {
    describe(variant.name, () => {
      for (const failure of FAILURES) {
        it(`${failure.name} at every step: unavailable with the fixed reason, the code logged, nothing cached`, async () => {
          await failAtEveryStep(variant, SPE, failure);
        });
      }
      for (const failure of FAILURES) {
        it(`${failure.name} on the probe of a fresh-required request over a warm cache: unavailable, the stored answer kept`, async () => {
          await probeFails(variant, SPE, failure);
        });
      }
      it("one 429 at any step is retried after the wait the reply asked for, and the answer is the clean answer", async () => {
        await retriedAtEveryStep(variant, SPE, "429");
      });
      it("one 503 at any step is retried after a back-off, and the answer is the clean answer", async () => {
        await retriedAtEveryStep(variant, SPE, "503");
      });
      it("one refused connection at any step is retried after a back-off, and the answer is the clean answer, never kp-failed", async () => {
        await retriedAtEveryStep(variant, SPE, "refused");
      });
      it("a graph reload at any step: the build is made once more and the answer is on the new graph", async () => {
        await reloadedAtEveryStep(variant, SPE);
      });
      it("a graph reload during the build and another during the rebuild: unavailable (graph), nothing cached", async () => {
        await reloadedTwice(variant, SPE);
      });
    });
  }

  const asrVariants = variants(ASR);
  for (const variant of [asrVariants.control, asrVariants.contextAlone]) {
    describe(`an ASR 9010 pair (a build of a different shape, with the walk of its own interfaces): ${variant.name}`, () => {
      for (const failure of FAILURES.filter((f) => ["429", "timeout", "no-graph"].includes(f.fault))) {
        it(`${failure.name} at every step: unavailable, nothing cached`, async () => {
          await failAtEveryStep(variant, ASR, failure);
        });
      }
      it("a graph reload at any step: the build is made once more and the answer is on the new graph", async () => {
        await reloadedAtEveryStep(variant, ASR);
      });
      it("two reloads: unavailable (graph), nothing cached", async () => {
        await reloadedTwice(variant, ASR);
      });
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Layer 2: II MS's attempts on a virtual clock
// ---------------------------------------------------------------------------------------------------------------

/** The binding's timeout: II MS counts an adapter call over 10 s as slow (design, section 4; contract, section 3). */
const BINDING_TIMEOUT_MS = 10_000;
/** RESIL-08: three attempts, with back-offs of 0.5 s and 1 s and no jitter. */
const BACKOFF_MS = [500, 1_000] as const;
const BUDGET_MS = 9_000;
const LIFETIME_MS = 30_000;
const seconds = (ms: number): string => `${ms / 1000} s`;

/**
 * Time that only the test moves. node:test's mock timers replace setTimeout, so the adapter's budget and build lifetime
 * fire when the clock is advanced past them, and the adapter's own clock (the cache's ages, `generatedAt`) reads the same
 * time. Nothing sleeps.
 */
class VirtualClock {
  elapsed = 0;
  private readonly t: TestContext;

  constructor(t: TestContext) {
    this.t = t;
    t.mock.timers.enable({ apis: ["setTimeout"] });
  }

  advanceTo(ms: number): void {
    assert.ok(ms >= this.elapsed, `the clock cannot go back from ${seconds(this.elapsed)} to ${seconds(ms)}`);
    this.t.mock.timers.tick(ms - this.elapsed);
    this.elapsed = ms;
  }

  /** The adapter's clock for one instance, counting how often it is read: a request that reaches the resolver reads it. */
  reader(): { now: () => Date; reads: () => number } {
    let reads = 0;
    return {
      now: () => {
        reads++;
        return new Date(NOW.getTime() + this.elapsed);
      },
      reads: () => reads,
    };
  }
}

/** Waits, as real time passes, until the condition holds; a deadline only turns a hang into a failure. */
async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
  const stop = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > stop) assert.fail(`never happened: ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface Held {
  release: () => void;
  fail: (error: unknown) => void;
}

/**
 * One instance's view of the shared fake Episteme. While it holds, a call waits as a slow build does and reaches the
 * fake only when the gate opens; `die` makes the held calls vanish, as a stopped process's do. A call whose signal
 * aborts stops waiting with the signal's reason.
 */
class Gate implements EpistemeApi {
  readonly upstream: FakeApi;
  holding = false;
  /** Holds only the calls this returns true for, in the fake's call labels (`device:`, `nb:`, `walk:`). */
  holdWhen: ((call: string) => boolean) | undefined;
  private readonly held = new Set<Held>();

  constructor(upstream: FakeApi) {
    this.upstream = upstream;
  }

  get heldCount(): number {
    return this.held.size;
  }

  /** The slow Episteme answers: everything held goes on, and nothing is held after. */
  open(): void {
    this.holding = false;
    this.holdWhen = undefined;
    const held = [...this.held];
    this.held.clear();
    for (const entry of held) entry.release();
  }

  /** The process stops: its held calls never answer. */
  die(): void {
    this.holding = false;
    this.holdWhen = undefined;
    const held = [...this.held];
    this.held.clear();
    for (const entry of held) entry.fail(new Error("the process stopped"));
  }

  async findDeviceByName(name: string, options?: CallOptions): Promise<Thing | undefined> {
    await this.pass(`device:${name}`, options?.signal);
    return this.upstream.findDeviceByName(name, options);
  }

  async neighbours(kpId: string, filter: NeighbourFilter, options?: CallOptions): Promise<Thing[]> {
    await this.pass(`nb:${kpId}:${filter.class}`, options?.signal);
    return this.upstream.neighbours(kpId, filter, options);
  }

  async walk(kpId: string, filter: WalkFilter, options?: CallOptions): Promise<Walk> {
    await this.pass(`walk:${kpId}:${filter.class}:${filter.depth}`, options?.signal);
    return this.upstream.walk(kpId, filter, options);
  }

  async dataAsOf(options?: CallOptions): Promise<string | undefined> {
    await this.pass("asOf", options?.signal);
    return this.upstream.dataAsOf(options);
  }

  private async pass(call: string, signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    if (!this.holding && this.holdWhen?.(call) !== true) return;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.held.delete(entry);
        reject(signal?.reason);
      };
      const entry: Held = {
        release: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        fail: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      this.held.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

interface Instance {
  adapter: RunningAdapter;
  gate: Gate;
  reads: () => number;
}

interface Attempt {
  n: number;
  startedAt: number;
  endedAt: number | undefined;
  instance: Instance;
  request: ContextRequestBody;
  sent: Tracked;
}

/** II MS: attempts that go out one at a time, each timed on the virtual clock. */
class IiMs {
  readonly attempts: Attempt[] = [];
  private readonly clock: VirtualClock;
  private readonly upstream: FakeApi;
  private readonly requestFor: (n: number) => ContextRequestBody;

  constructor(clock: VirtualClock, upstream: FakeApi, requestFor: (n: number) => ContextRequestBody) {
    this.clock = clock;
    this.upstream = upstream;
    this.requestFor = requestFor;
  }

  /** The next attempt goes out now, to this instance, and returns once the instance has taken it up (or answered it). */
  async send(instance: Instance, request?: ContextRequestBody): Promise<Attempt> {
    const n = this.attempts.length + 1;
    const body = request ?? this.requestFor(n);
    const reads = instance.reads();
    const attempt: Attempt = {
      n,
      startedAt: this.clock.elapsed,
      endedAt: undefined,
      instance,
      request: body,
      sent: tracked(postResolve(instance.adapter.base, body)),
    };
    attempt.sent.reply.then(
      () => void (attempt.endedAt = this.clock.elapsed),
      () => undefined,
    );
    this.attempts.push(attempt);
    await until(() => instance.reads() > reads || attempt.sent.settled(), `attempt ${n} reached the adapter`);
    return attempt;
  }

  /**
   * The attempt's answer. With `at` the clock first goes there, which is when the answer is expected: the answer must have
   * come, and within the binding's timeout. HTTP 200 whatever it says.
   */
  async answer(attempt: Attempt, at?: number): Promise<Asked> {
    if (at !== undefined) this.clock.advanceTo(at);
    await until(() => attempt.sent.settled(), `attempt ${attempt.n} was not answered by ${seconds(this.clock.elapsed)}`);
    const reply: Reply = await attempt.sent.reply;
    const took = (attempt.endedAt ?? Number.NaN) - attempt.startedAt;
    assert.ok(took <= BINDING_TIMEOUT_MS, `attempt ${attempt.n} took ${seconds(took)}, over the binding's timeout of ${seconds(BINDING_TIMEOUT_MS)}`);
    const body = okBody(reply);
    assertOneIssueCode(body, `attempt ${attempt.n}`);
    record("attempt", attempt.request, reply);
    return { reply, logs: attempt.instance.adapter.logs, api: this.upstream, request: attempt.request, body };
  }

  /** Waits the back-off after the attempt, then the clock stands at the start of the next one. */
  backOff(attempt: Attempt): void {
    assert.ok(attempt.endedAt !== undefined, `attempt ${attempt.n} is not answered yet`);
    const wait = BACKOFF_MS[attempt.n - 1];
    assert.ok(wait !== undefined, "II MS makes three attempts");
    this.clock.advanceTo(attempt.endedAt + wait);
  }
}

/**
 * Waits until the instance holds the calls of the attempt's build. An attempt answered at once, such as a 400, never
 * starts one, and then the test says how it was answered instead of waiting for a build.
 */
async function untilBuilding(instance: Instance, attempt: Attempt, held = 2): Promise<void> {
  await until(() => instance.gate.heldCount >= held || attempt.sent.settled(), `the build of attempt ${attempt.n} has started`);
  if (attempt.sent.settled()) {
    const reply = await attempt.sent.reply;
    assert.fail(`attempt ${attempt.n} was answered at once instead of starting a build: HTTP ${reply.status} ${reply.text.slice(0, 200)}`);
  }
}

interface Rig {
  clock: VirtualClock;
  upstream: FakeApi;
  instances: Instance[];
  ii: IiMs;
  close: () => Promise<void>;
}

/** The instances of one adapter (or more) over one shared fake Episteme, each holding its calls until its gate opens. */
async function rig(
  t: TestContext,
  options: { request: (n: number) => ContextRequestBody; instances?: number; maxBuilds?: number; hold?: boolean },
): Promise<Rig> {
  const clock = new VirtualClock(t);
  const upstream = twoSites();
  const instances: Instance[] = [];
  for (let i = 0; i < (options.instances ?? 1); i++) instances.push(await instance(clock, upstream, options));
  return {
    clock,
    upstream,
    instances,
    ii: new IiMs(clock, upstream, options.request),
    close: async () => {
      for (const each of instances) {
        each.gate.open();
        await each.adapter.close();
      }
    },
  };
}

async function instance(
  clock: VirtualClock,
  upstream: FakeApi,
  options: { maxBuilds?: number; hold?: boolean },
): Promise<Instance> {
  const gate = new Gate(upstream);
  gate.holding = options.hold ?? true;
  const reader = clock.reader();
  const adapter = await startAdapter({ api: gate, now: reader.now, budgetMs: BUDGET_MS, buildLifetimeMs: LIFETIME_MS, maxBuilds: options.maxBuilds });
  return { adapter, gate, reads: reader.reads };
}

const firstBox = SPE[0];
/** How many lookups of the first box Episteme has had: one for each build that reached it, and one for each probe. */
const lookups = (upstreamApi: FakeApi): number => upstreamApi.countCalls(`device:${firstBox}`);

/** The two requests II MS may send for a pair: a context alone, or scope and context naming the same pair. */
const TIMELINE = [variants(SPE).contextAlone, variants(SPE).both];

const ids = (mode: Mode, variant: Variant) => (n: number) => variant.request(`req-ii-${n}`, mode);

describe("II MS's three attempts against a cold build: the rows of the design's table, on a virtual clock", () => {
  for (const variant of TIMELINE) {
    for (const buildMs of [11_000, 13_000, 15_000]) {
      it(`${variant.name}, cached-ok, a build of ${seconds(buildMs)}: attempt 1 is cut off at the budget and attempt 2 joins the build and is answered when it ends`, async (t) => {
        const r = await rig(t, { request: ids("cached-ok", variant) });
        const [a] = r.instances;
        assert.ok(a);
        try {
          const first = await r.ii.send(a);
          await untilBuilding(a, first);
          assertUnavailable(await r.ii.answer(first, BUDGET_MS), REASON.resolving, "attempt 1 is cut off at the budget");

          r.ii.backOff(first);
          const second = await r.ii.send(a);
          r.clock.advanceTo(buildMs);
          a.gate.open(); // the build ends
          const answered = await r.ii.answer(second);
          assertClean(answered, variant, "HIT", `attempt 2 at ${seconds(buildMs)}`);
          assert.equal(lookups(r.upstream), 1, "one build served both attempts");

          const before = r.upstream.calls.length;
          const third = await r.ii.answer(await r.ii.send(a));
          assertClean(third, variant, "HIT", "a request after the build is answered from the cache");
          assert.equal(r.upstream.calls.length, before, "and makes no Episteme call");
        } finally {
          await r.close();
        }
      });
    }

    for (const buildMs of [20_000, 28_000]) {
      it(`${variant.name}, cached-ok, a build of ${seconds(buildMs)}: attempt 2 is cut off at its own budget and attempt 3 joins the build`, async (t) => {
        const r = await rig(t, { request: ids("cached-ok", variant) });
        const [a] = r.instances;
        assert.ok(a);
        try {
          const first = await r.ii.send(a);
          await untilBuilding(a, first);
          assertUnavailable(await r.ii.answer(first, BUDGET_MS), REASON.resolving, "attempt 1");
          r.ii.backOff(first);
          const second = await r.ii.send(a);
          assertUnavailable(await r.ii.answer(second, second.startedAt + BUDGET_MS), REASON.resolving, "attempt 2 is cut off 9 s after it started");
          r.ii.backOff(second);
          assert.equal(r.clock.elapsed, 19_500, "attempt 3 starts at 19.5 s");
          const third = await r.ii.send(a);
          r.clock.advanceTo(buildMs);
          a.gate.open();
          assertClean(await r.ii.answer(third), variant, "HIT", `attempt 3 at ${seconds(buildMs)}`);
          assert.equal(lookups(r.upstream), 1, "one build served all three attempts");
        } finally {
          await r.close();
        }
      });
    }
  }

  for (const variant of TIMELINE) {
    it(`${variant.name}: a build that ends after attempt 3's budget: all three attempts are unavailable and II MS fails closed, but the build fills the cache for the next request`, async (t) => {
      const r = await rig(t, { request: ids("cached-ok", variant) });
      const [a] = r.instances;
      assert.ok(a);
      try {
        const first = await r.ii.send(a);
        await untilBuilding(a, first);
        assertUnavailable(await r.ii.answer(first, 9_000), REASON.resolving, "attempt 1 at 9 s");
        r.ii.backOff(first);
        const second = await r.ii.send(a);
        assertUnavailable(await r.ii.answer(second, 18_500), REASON.resolving, "attempt 2 at 18.5 s");
        r.ii.backOff(second);
        const third = await r.ii.send(a);
        assertUnavailable(await r.ii.answer(third, 28_500), REASON.resolving, "attempt 3 at 28.5 s");
        assert.deepEqual(r.ii.attempts.map((attempt) => attempt.n), [1, 2, 3]);

        r.clock.advanceTo(29_000);
        a.gate.open(); // the build ends 0.5 s after II MS gave up, inside its 30 s lifetime
        const next = await r.ii.answer(await r.ii.send(a));
        assertClean(next, variant, "HIT", "the next request is served from what the build stored");
        assert.equal(lookups(r.upstream), 1, "no second build");
      } finally {
        await r.close();
      }
    });

    it(`${variant.name}: a build that never ends: three unavailable answers, then its lifetime aborts it and frees its slot, and the next request builds again`, async (t) => {
          const r = await rig(t, { request: ids("cached-ok", variant), maxBuilds: 1 });
      const [a] = r.instances;
      assert.ok(a);
      try {
        const first = await r.ii.send(a);
        await untilBuilding(a, first);
        assertUnavailable(await r.ii.answer(first, 9_000), REASON.resolving, "attempt 1");
        r.ii.backOff(first);
        const second = await r.ii.send(a);
        assertUnavailable(await r.ii.answer(second, 18_500), REASON.resolving, "attempt 2");
        r.ii.backOff(second);
        const third = await r.ii.send(a);
        assertUnavailable(await r.ii.answer(third, 28_500), REASON.resolving, "attempt 3");
        assert.equal(a.gate.heldCount, 2, "the build's calls are still held");

        r.clock.advanceTo(LIFETIME_MS);
        await until(() => a.gate.heldCount === 0, "the lifetime aborts the build with every call it holds");
        a.gate.open(); // Episteme answers again
        r.clock.advanceTo(31_000);
        const next = await r.ii.answer(await r.ii.send(a));
        assertClean(next, variant, "MISS", "a new build: nothing was cached, and the only slot is free again");
        assert.equal(lookups(r.upstream), 1, "the aborted build never reached Episteme; the new one did");
      } finally {
        await r.close();
      }
    });

    it(`${variant.name}: a build that fails after its caller left: attempt 2, which joined it, is unavailable; attempt 3 builds again once Episteme is back, and nothing was cached`, async (t) => {
          const r = await rig(t, { request: ids("cached-ok", variant) });
      const [a] = r.instances;
      assert.ok(a);
      try {
        const first = await r.ii.send(a);
        await untilBuilding(a, first);
        assertUnavailable(await r.ii.answer(first, BUDGET_MS), REASON.resolving, "attempt 1");
        r.ii.backOff(first);
        const second = await r.ii.send(a);

        r.clock.advanceTo(13_000);
        r.upstream.failWith(upstreamError("UPSTREAM_ERROR", "Episteme answered HTTP 503."), "nb:"); // the build fails at its second step
        a.gate.open();
        const failed = await r.ii.answer(second);
        assertUnavailable(failed, REASON.error, "attempt 2 at 13 s");
        assertOneFailureLogged(failed, "UPSTREAM_ERROR", "attempt 2");

        r.ii.backOff(second);
        r.upstream.recover();
        const third = await r.ii.answer(await r.ii.send(a));
        assertClean(third, variant, "MISS", "attempt 3 builds again: the failure was not cached");
        assert.equal(lookups(r.upstream), 2, "two builds in all");
      } finally {
        await r.close();
      }
    });

    it(`${variant.name}: fresh-required: attempt 2's probe confirms the build in flight, which has a dated reply, and joins it with one extra call`, async (t) => {
          const r = await rig(t, { request: ids("fresh-required", variant), hold: false });
      const [a] = r.instances;
      assert.ok(a);
      try {
        a.gate.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer and name the graph; the reads after them are held
        const first = await r.ii.send(a);
        await untilBuilding(a, first, 1); // the lookups have answered; the build is held at its next step
        assertUnavailable(await r.ii.answer(first, BUDGET_MS), REASON.resolving, "attempt 1");
        r.ii.backOff(first);
        const second = await r.ii.send(a);
        await until(() => lookups(r.upstream) === 2, "attempt 2 made its one probe call");
        r.clock.advanceTo(13_000);
        a.gate.open();
        assertClean(await r.ii.answer(second), variant, "HIT", "attempt 2 joined the build after its probe");
        assert.equal(lookups(r.upstream), 2, "the build's lookup of the first box and the one probe; no second build");
      } finally {
        await r.close();
      }
    });

    it(`${variant.name}: a graph reload between attempts: cached-ok keeps the cached load, fresh-required builds again on the new one`, async (t) => {
          const r = await rig(t, { request: (n) => variant.request(`req-ii-${n}`, n === 3 ? "fresh-required" : "cached-ok"), hold: false });
      const [a] = r.instances;
      assert.ok(a);
      try {
        const first = await r.ii.answer(await r.ii.send(a));
        assertClean(first, variant, "MISS", "attempt 1");
        assert.equal(first.body.kpVersion?.version, DEFAULT_GRAPH.dataAsOf);

        r.ii.backOff(r.ii.attempts[0] as Attempt);
        r.upstream.reload(G2);
        const second = await r.ii.answer(await r.ii.send(a));
        assertClean(second, variant, "HIT", "attempt 2 is answered from the cache");
        assert.equal(second.body.kpVersion?.version, DEFAULT_GRAPH.dataAsOf, "cached-ok may use the cached load");

        const third = await r.ii.answer(await r.ii.send(a));
        assertClean(third, variant, "MISS", "attempt 3 is fresh-required: its probe names the new load, so it builds again");
        assert.equal(third.body.kpVersion?.version, G2.dataAsOf);

        const fourth = await r.ii.answer(await r.ii.send(a, variant.request("req-ii-4")));
        assertClean(fourth, variant, "HIT", "and the new answer is the stored one");
        assert.equal(fourth.body.kpVersion?.version, G2.dataAsOf);
      } finally {
        await r.close();
      }
    });
  }
});

for (const variant of TIMELINE) {
  describe(`${variant.name}: a retry that reaches a second instance sharing the fake Episteme, and a restart: each instance has its own cache and slots`, () => {
    const request = ids("cached-ok", variant);

    it("routed A, B, B: B builds from 9.5 s, attempt 2 is cut off at its budget and attempt 3 joins B's build", async (t) => {
      const r = await rig(t, { request, instances: 2 });
      const [a, b] = r.instances;
      assert.ok(a && b);
      try {
        const first = await r.ii.send(a);
        await untilBuilding(a, first);
        assertUnavailable(await r.ii.answer(first, 9_000), REASON.resolving, "attempt 1, on A");
        r.ii.backOff(first);
        const second = await r.ii.send(b);
        await untilBuilding(b, second); // B knows nothing of A's build
        assertUnavailable(await r.ii.answer(second, 18_500), REASON.resolving, "attempt 2, on B");
        r.ii.backOff(second);
        const third = await r.ii.send(b);
        r.clock.advanceTo(22_500); // B's build, 13 s from 9.5 s
        b.gate.open();
        assertClean(await r.ii.answer(third), variant, "HIT", "attempt 3 joined B's build");
        assert.equal(lookups(r.upstream), 1, "only B's build has reached Episteme so far");

        a.gate.open();
        await until(() => lookups(r.upstream) === 2, "A's build, still running in the background, reaches Episteme");
      } finally {
        await r.close();
      }
    });

    it("routed A, B, A: A's build is stored at 13 s and attempt 3 is answered from A's cache", async (t) => {
      const r = await rig(t, { request, instances: 2 });
      const [a, b] = r.instances;
      assert.ok(a && b);
      try {
        const first = await r.ii.send(a);
        await untilBuilding(a, first);
        assertUnavailable(await r.ii.answer(first, 9_000), REASON.resolving, "attempt 1, on A");
        r.ii.backOff(first);
        const second = await r.ii.send(b);
        r.clock.advanceTo(13_000);
        a.gate.open(); // A's build ends and fills A's cache
        const { length: steps } = await stepsOf(SPE);
        await until(() => r.upstream.calls.length === steps, "A's build has made all its calls");
        assertUnavailable(await r.ii.answer(second, 18_500), REASON.resolving, "attempt 2, on B");
        r.ii.backOff(second);
        const before = r.upstream.calls.length;
        const third = await r.ii.answer(await r.ii.send(a));
        assertClean(third, variant, "HIT", "attempt 3 on A is answered from A's cache");
        assert.equal(r.upstream.calls.length, before, "with no Episteme call");
      } finally {
        await r.close();
      }
    });

    it("routed A, B, C: the third instance starts a build at 19.5 s that cannot end by 28.5 s, so II MS does not converge", async (t) => {
      const r = await rig(t, { request, instances: 3 });
      const [a, b, c] = r.instances;
      assert.ok(a && b && c);
      try {
        let previous: Attempt | undefined;
        for (const [i, each] of [a, b, c].entries()) {
          if (previous) r.ii.backOff(previous);
          const attempt = await r.ii.send(each);
          await untilBuilding(each, attempt);
          const answered = await r.ii.answer(attempt, attempt.startedAt + BUDGET_MS);
          assertUnavailable(answered, REASON.resolving, `attempt ${i + 1}, ${seconds(attempt.startedAt)} to ${seconds(attempt.startedAt + BUDGET_MS)}`);
          previous = attempt;
        }
        assert.deepEqual(r.ii.attempts.map((attempt) => attempt.startedAt), [0, 9_500, 19_500]);
      } finally {
        await r.close();
      }
    });

    it("a restart after a warm answer: the new instance has an empty cache, builds again and answers the same knowledge", async (t) => {
      const r = await rig(t, { request, hold: false });
      const [a] = r.instances;
      assert.ok(a);
      try {
        const before = await r.ii.answer(await r.ii.send(a));
        assertClean(before, variant, "MISS", "before the restart");
        await a.adapter.close();

        const restarted = await instance(r.clock, r.upstream, { hold: false });
        r.instances.push(restarted);
        const calls = r.upstream.calls.length;
        const after = await r.ii.answer(await r.ii.send(restarted));
        assertClean(after, variant, "MISS", "after the restart: nothing was kept");
        assert.ok(r.upstream.calls.length > calls, "the new instance asked Episteme");
        assert.deepEqual(after.body.knowledge, before.body.knowledge, "the same knowledge");
      } finally {
        await r.close();
      }
    });

    it("a restart in the middle of a build: the new instance knows nothing of it, builds its own, and attempt 3 joins that", async (t) => {
      const r = await rig(t, { request });
      const [a] = r.instances;
      assert.ok(a);
      try {
        const first = await r.ii.send(a);
        await untilBuilding(a, first);
        assertUnavailable(await r.ii.answer(first, BUDGET_MS), REASON.resolving, "attempt 1");

        r.clock.advanceTo(10_000);
        await a.adapter.close();
        a.gate.die(); // the process is gone, and so is the build it was running
        const restarted = await instance(r.clock, r.upstream, {});
        r.instances.push(restarted);

        r.clock.advanceTo(10_500);
        const second = await r.ii.send(restarted);
        await untilBuilding(restarted, second); // it knows nothing of the dead process's build
        assertUnavailable(await r.ii.answer(second, 19_500), REASON.resolving, "attempt 2, cut off at its budget");
        r.ii.backOff(second);
        const third = await r.ii.send(restarted);
        r.clock.advanceTo(23_500); // 13 s from 10.5 s
        restarted.gate.open();
        assertClean(await r.ii.answer(third), variant, "HIT", "attempt 3 joined the restarted instance's build");
        assert.equal(lookups(r.upstream), 1, "the dead process's build never reached Episteme; the new one did");
      } finally {
        await r.close();
      }
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 2 with the production retries (issue 24): the real EpistemeClient, with its own waits of 0.5, 1 and 2 s on the
// virtual clock, behind II MS's three attempts. `kp-failed` and `still-resolving` arrive when the design says they do:
// a total outage with refused connections gives kp-failed to attempt 1 at about 3.5 s; a gateway that answers 504 after
// T seconds ends a call's tries at 4T + 3.5 s, so with T = 5 s attempts 1 and 2 are cut off at their budgets
// (still-resolving) and attempt 3, which joins the same build, gets kp-failed at 23.5 s; with T = 7 s every attempt is
// still-resolving, the build's lifetime aborts it at 30 s, and the next request builds again.
// ---------------------------------------------------------------------------------------------------------------

/** How a try of the real client ends on the virtual clock: refused at once, a 504 after `afterMs`, or Episteme answers. */
type Behaviour = { kind: "refused" } | { kind: "504"; afterMs: number } | { kind: "serve" };

/** Steps the virtual clock to `to` in steps of 0.5 s, letting every continuation run after each step, so waits that a step ends are followed by their next ones. */
async function runTo(clock: VirtualClock, to: number, step = 500): Promise<void> {
  while (clock.elapsed < to) {
    clock.advanceTo(Math.min(to, clock.elapsed + step));
    await turn();
  }
}

async function clientRig(t: TestContext, variant: Variant, first: Behaviour) {
  const clock = new VirtualClock(t);
  const upstream = twoSites();
  const waits: number[] = [];
  const sent: string[] = [];
  let hanging = 0;
  const state = { behaviour: first };
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push(labelOf(url));
    const how = state.behaviour;
    if (how.kind === "refused") {
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" }) });
    }
    if (how.kind === "504") {
      hanging++;
      try {
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, how.afterMs);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      } finally {
        hanging--;
      }
      return new Response("{}", { status: 504 });
    }
    return serve(upstream, url, true);
  }) as typeof fetch;
  const client = new EpistemeClient({
    baseUrl: "https://episteme.example/api/v1/knowledge",
    ontologyId: "1000053",
    apiKey: KEY,
    minIntervalMs: 0,
    timeoutMs: 8_000,
    fetchImpl,
    sleep: (ms) => {
      waits.push(ms);
      return new Promise<void>((resolve) => setTimeout(resolve, ms));
    },
  });
  const reader = clock.reader();
  const adapter = await startAdapter({ api: client, now: reader.now, budgetMs: BUDGET_MS, buildLifetimeMs: LIFETIME_MS });
  const target: Instance = { adapter, gate: new Gate(upstream), reads: reader.reads };
  return {
    clock,
    upstream,
    target,
    ii: new IiMs(clock, upstream, ids("cached-ok", variant)),
    waits,
    sent,
    hanging: () => hanging,
    behave: (next: Behaviour) => void (state.behaviour = next),
    /** Moves the virtual clock far on first, so a request a failed test left unanswered ends and the server can close. */
    close: async () => {
      await runTo(clock, clock.elapsed + 70_000, 5_000);
      await adapter.close();
    },
  };
}

describe("II MS's three attempts with the production retries of the Episteme client (issue 24)", () => {
  for (const variant of TIMELINE) {
    it(`${variant.name}: refused connections: attempt 1 is kp-failed at about 3.5 s, and the calls waited 0.5, 1 and 2 s`, async (t) => {
      const r = await clientRig(t, variant, { kind: "refused" });
      try {
        const first = await r.ii.send(r.target);
        await runTo(r.clock, 3_500);
        const answered = await r.ii.answer(first);
        assertUnavailable(answered, REASON.failed, "attempt 1: every try of the build's calls was refused");
        assertOneFailureLogged(answered, "UPSTREAM_UNAVAILABLE", "attempt 1");
        assert.equal(first.endedAt, 3_500, `the 4th try failed 3.5 s after the first; the answer came at ${seconds(first.endedAt ?? Number.NaN)}`);
        assert.deepEqual([...new Set(r.waits)].sort((a, b) => a - b), [500, 1_000, 2_000], "the client's waits: 0.5, 1 and 2 s");
      } finally {
        await r.close();
      }
    });

    it(`${variant.name}: a gateway that answers 504 after 5 s: attempts 1 and 2 are still-resolving, attempt 3 joins the build and gets kp-failed at 23.5 s`, async (t) => {
      const r = await clientRig(t, variant, { kind: "504", afterMs: 5_000 });
      try {
        const first = await r.ii.send(r.target);
        await until(() => r.sent.length >= 2, "the build's lookups reached Episteme");
        await runTo(r.clock, BUDGET_MS);
        assertUnavailable(await r.ii.answer(first), REASON.resolving, "attempt 1 at 9 s: the build is in its retries");
        r.ii.backOff(first);
        await turn();
        const second = await r.ii.send(r.target);
        await runTo(r.clock, 18_500);
        assertUnavailable(await r.ii.answer(second), REASON.resolving, "attempt 2 at 18.5 s: it joined the build, still in its retries");
        r.ii.backOff(second);
        await turn();
        assert.equal(r.clock.elapsed, 19_500, "attempt 3 starts at 19.5 s");
        const third = await r.ii.send(r.target);
        await runTo(r.clock, 23_500);
        const answered = await r.ii.answer(third);
        assertUnavailable(answered, REASON.failed, "attempt 3 joined the build, whose 4 tries of 5 s and 3 waits ended at 23.5 s");
        assertOneFailureLogged(answered, "UPSTREAM_UNAVAILABLE", "attempt 3");
        assert.equal(third.endedAt, 23_500, `the answer came at ${seconds(third.endedAt ?? Number.NaN)}`);
        assert.equal(lookups(r.upstream), 0, "Episteme itself never answered: every try was a 504");
      } finally {
        await r.close();
      }
    });

    it(`${variant.name}: a gateway that answers 504 after 7 s: three still-resolving answers, the lifetime aborts the build at 30 s, and the next request builds again`, async (t) => {
      const r = await clientRig(t, variant, { kind: "504", afterMs: 7_000 });
      try {
        const first = await r.ii.send(r.target);
        await until(() => r.sent.length >= 2, "the build's lookups reached Episteme");
        await runTo(r.clock, 9_000);
        assertUnavailable(await r.ii.answer(first), REASON.resolving, "attempt 1 at 9 s");
        r.ii.backOff(first);
        await turn();
        const second = await r.ii.send(r.target);
        await runTo(r.clock, 18_500);
        assertUnavailable(await r.ii.answer(second), REASON.resolving, "attempt 2 at 18.5 s");
        r.ii.backOff(second);
        await turn();
        const third = await r.ii.send(r.target);
        await runTo(r.clock, 28_500);
        assertUnavailable(await r.ii.answer(third), REASON.resolving, "attempt 3 at 28.5 s: the build's tries cannot end by then (4 x 7 s and 3.5 s)");

        r.behave({ kind: "serve" }); // Episteme answers again
        await runTo(r.clock, LIFETIME_MS);
        await until(() => r.hanging() === 0, "the lifetime aborts every call the build holds");
        await runTo(r.clock, 31_000);
        const next = await r.ii.answer(await r.ii.send(r.target));
        assertClean(next, variant, "MISS", "a new build: nothing was cached, and no kp-failed was remembered");
        assert.ok(lookups(r.upstream) >= 1, "the new build reached Episteme");
      } finally {
        await r.close();
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The platform harness on every distinct answer above (opt-in)
// ---------------------------------------------------------------------------------------------------------------

/** The scope and context of a request, as the form it takes. */
const formOf = (request: ContextRequestBody): "scope" | "context" | "scope and context" =>
  request.scope === undefined ? "context" : request.context === undefined ? "scope" : "scope and context";

/**
 * The `schemaProblems` check of assertAnswer is a partial, hand-written one. This group runs the platform harness, with
 * the response schema, on what the scenarios above produced: it needs IM_INTENT_DIR (scripts/check-contract.sh sets it).
 * It judges what the earlier describes of this file recorded in this process, so run the whole file, not a filtered part.
 * The last test here asks the harness about the date-time rule of the in-process check (CR-004): the check must not be
 * stricter than the harness, nor looser, so each sample of DATE_TIME_SAMPLES is judged by both.
 */
describe("the platform harness on the answers of the scenarios above (opt-in: IM_INTENT_DIR, or scripts/check-contract.sh)", { skip: HARNESS_SKIP }, () => {
  it("every distinct request and answer of the faults, the recoveries and the attempts passes the harness", async () => {
    const all = [...recorded.values()];
    const bodyOf = (entry: Recorded) => JSON.parse(entry.response) as ResolveResponseBody;
    const answers = (layer: Layer, status: string) => all.filter((entry) => entry.layer === layer && entry.status === status);
    const reasonOf = (entry: Recorded) => String(bodyOf(entry).issues?.[0]?.message);

    // what was recorded must cover what the finding asks for, or a run that records nothing would pass
    for (const layer of ["fault", "attempt"] as const) {
      assert.ok(answers(layer, "unavailable").length > 0, `${layer}: an unavailable answer was recorded`);
      assert.ok(answers(layer, "ok").length > 0, `${layer}: an ok answer was recorded`);
    }
    assert.ok(answers("fault", "needs-enrichment").length > 0, "fault: a needs-enrichment answer (a scope term beside the context pair) was recorded");
    // layer 1 cuts nothing off at the budget, so it records every reason but `resolving`; layer 2 records the budget's cut-offs
    for (const name of ["error", "timeout", "graph", "failed"] as const) {
      assert.ok(answers("fault", "unavailable").some((entry) => REASON[name].test(reasonOf(entry))), `fault: an unavailable answer with the reason ${name}`);
    }
    for (const name of ["resolving", "error", "failed"] as const) {
      assert.ok(answers("attempt", "unavailable").some((entry) => REASON[name].test(reasonOf(entry))), `attempt: an unavailable answer with the reason ${name}`);
    }
    // no answer carries both codes, or any other: every unavailable answer of both layers holds one issue with one of the four codes
    for (const entry of all.filter((each) => each.status === "unavailable")) {
      const issues = bodyOf(entry).issues ?? [];
      assert.equal(issues.length, 1, `${entry.name}: one issue, ${JSON.stringify(issues)}`);
      assert.ok(UNAVAILABLE_CODES.includes(String(issues[0]?.code)), `${entry.name}: the issue code ${String(issues[0]?.code)}`);
    }
    for (const code of ["kp-failed", "still-resolving"]) {
      assert.ok(
        all.some((entry) => entry.status === "unavailable" && bodyOf(entry).issues?.[0]?.code === code),
        `a ${code} answer was recorded, so the harness judges one`,
      );
    }
    const okForms = new Set(answers("fault", "ok").map((entry) => formOf(entry.request as ContextRequestBody)));
    assert.deepEqual([...okForms].sort(), ["context", "scope", "scope and context"], "fault: an ok answer for each request form");
    assert.ok(all.some((entry) => entry.layer === "fault" && JSON.stringify(entry.request).includes(ASR[0])), "fault: the ASR 9010 pair was recorded");
    for (const graph of [G2, G3]) {
      assert.ok(all.some((entry) => bodyOf(entry).kpVersion?.version === graph.dataAsOf), `an answer on the graph reloaded as ${graph.dataAsOf} was recorded`);
    }
    const generatedAt = new Set(answers("attempt", "ok").map((entry) => bodyOf(entry).kpVersion?.generatedAt));
    assert.ok(generatedAt.size > 1, "the attempts' answers were generated at more than one time of the virtual clock");

    await assertPassesHarness(all);
  });

  it("the harness rejects an answer that breaks the response schema, kpVersion.generatedAt that is not a date-time first, and leaves no failing fixture behind", async () => {
    const good = await ask(
      twoSites(),
      contextRequest(pairsContext(SPE), { entities: [pairEntity("s1", SPE)], requestId: "req-fi-negative", correlationId: "corr-fi-negative" }),
    );
    assert.equal(good.body.status, "ok");
    const table = brokenAnswers(good.body);
    assert.equal(table[0]?.names, "kpVersion.generatedAt", "the first broken answer has a generatedAt that is not a date-time");
    const broken = table.map((answer, i) => ({ answer, capture: { name: `broken-${String(i + 1).padStart(2, "0")}`, request: good.request, response: JSON.stringify(answer.body) } }));

    const judged = await judge([{ name: "control", request: good.request, response: good.reply.text }, ...broken.map((entry) => entry.capture)], false);
    if (process.env.KEEP_CONTRACT_CAPTURE === undefined) assert.equal(existsSync(judged.dir), false, "the folder with the rejected fixtures is removed");
    const verdict = (kind: "request" | "response", name: string) => judged.results.find((r) => r.file === `valid/resolve-${kind}-${name}.json`);
    assert.equal(verdict("response", "control")?.outcome, "PASS", "the same answer, unbroken, passes");
    for (const { answer, capture } of broken) {
      const result = verdict("response", capture.name);
      assert.equal(result?.outcome, "FAIL", `${answer.name}: the harness fails the answer`);
      assert.ok(
        result?.violations.some((v) => v.rule === "RESP_SCHEMA" && v.path === answer.path && v.keyword === answer.keyword),
        `${answer.name}: RESP_SCHEMA at ${answer.path} (${answer.keyword}), got ${JSON.stringify(result?.violations)}`,
      );
    }
  });

  it("the date-time rule of the in-process check gives the harness's verdict on every sample, as kpVersion.generatedAt and as a reading's observedAt", async () => {
    const good = await ask(
      twoSites(),
      contextRequest(pairsContext(SPE), { entities: [pairEntity("s1", SPE)], requestId: "req-fi-date-time", correlationId: "corr-fi-date-time" }),
    );
    assert.equal(good.body.status, "ok");
    // one capture for each sample and member: the good answer with only that value changed, so the harness can fail it for nothing else
    const cases = (["generatedAt", "observedAt"] as const).flatMap((member) =>
      DATE_TIME_SAMPLES.map(([value, expected], i) => {
        const { body, path } = withDateTime(good.body, member, value);
        const name = `${member === "generatedAt" ? "generated-at" : "observed-at"}-${String(i + 1).padStart(2, "0")}`;
        return { member, value, expected, path, body, name, response: JSON.stringify(body) };
      }),
    );
    assert.equal(cases.length, 2 * DATE_TIME_SAMPLES.length);
    const judged = await judge([{ name: "control", request: good.request, response: good.reply.text }, ...cases.map(({ name, response }) => ({ name, request: good.request, response }))], false);
    const verdict = (name: string) => judged.results.find((r) => r.file === `valid/resolve-response-${name}.json`);
    assert.equal(verdict("control")?.outcome, "PASS", "the good answer, unchanged, passes");

    const disagreements: string[] = [];
    let taken = 0;
    for (const { member, value, expected, path, body, name } of cases) {
      const result = verdict(name);
      const harness = result?.outcome === "PASS";
      const inProcess = schemaProblems(body, good.request).length === 0;
      if (harness) taken += 1;
      if (harness !== expected || inProcess !== harness || isHarnessDateTime(value) !== harness) {
        disagreements.push(`${member} ${JSON.stringify(value)}: table ${String(expected)}, harness ${String(harness)}, in-process ${String(inProcess)}, isHarnessDateTime ${String(isHarnessDateTime(value))}`);
      }
      if (!harness) {
        // refused for this value and for nothing else: one RESP_SCHEMA violation, at the member, by its format, or by its type for a value that is not text
        const keyword = typeof value === "string" ? "format" : "type";
        assert.deepEqual(
          result?.violations.map((v) => `${v.rule} ${v.path} ${v.keyword}`),
          [`RESP_SCHEMA ${path} ${keyword}`],
          `${member} ${JSON.stringify(value)}: how the harness refuses it`,
        );
      }
    }
    assert.deepEqual(disagreements, [], "the harness and the in-process check agree on every sample");
    // the comparison must have both sides: values the harness takes and values it refuses
    assert.equal(taken, 2 * DATE_TIME_SAMPLES.filter(([, expected]) => expected).length, "the harness takes the values of the table that it takes, and no others");
    assert.ok(taken >= 40 && cases.length - taken >= 60, `values on both sides: ${String(taken)} taken of ${String(cases.length)}`);
  });
});
