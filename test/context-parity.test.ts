// The context path answers a pair as the scope path does (PRD, The context path, "The same answer"; issues 14 and 22). For each
// pinned one-pair scenario of one-pair-answers.ts (grounded, not-found, needs-enrichment, partial, unavailable and the
// fixed response-too-large answer), the answer to a request that names the pair in the `context` is compared with the
// pinned answer to the scope request: with the pair in both scope and context it is the same body and the same X-Cache;
// with the pair in the context alone it is that body with its own identity, `entities: []` (none at all on
// `unavailable`), no hint in unresolved[] and no `ref` on an issue, whatever the pair is named in `boxPairs`: the name is
// neither part of the answer nor of the cache key. A pair built by one kind of request serves the other, under one
// ordered, exact-case cache key, including a build still in flight; a failure is cached by neither.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import { upstream } from "../src/errors.ts";
import {
  echoOf,
  okBody,
  postResolve,
  type Reply,
  type ResolveRequestBody,
  type ResolveResponseBody,
  resolveRequest,
  startAdapter,
  waitFor,
} from "./contract-helpers.ts";
import {
  ASR,
  contextRequest,
  contextOnly,
  countingClock,
  MISSING,
  namedPairContext,
  pairsContext,
  SPE,
  sourceOrder,
  tracked,
  turn,
  untilBuilding,
  withoutScope,
} from "./context-helpers.ts";
import { FakeApi, lpeSite, speSite } from "./helpers.ts";
import { NOW, type Recorded, type Scenario, scenarios } from "./one-pair-answers.ts";

const FIXTURES = new URL("./fixtures/one-pair/", import.meta.url);

interface Fixture {
  xCache: string | null;
  body: Record<string, unknown>;
}

const fixture = (name: string): Fixture => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8")) as Fixture;

/** The two boxes of the one device pair a scenario's scope request names. */
function boxesOf(request: ResolveRequestBody): [string, string] {
  const members = (request.scope.entities[0]?.members ?? []) as Array<{ id: string }>;
  return [String(members[0]?.id), String(members[1]?.id)];
}

/** What record() keeps, and the HTTP status: a test of the answer asserts it, so one failing request fails its own tests only. */
interface Answered extends Recorded {
  status: number;
}

/** The scenario's requests, each rewritten by `build`, sent in turn to one adapter whose clock is pinned, as record() does. */
async function recordWith(name: string, build: (request: ResolveRequestBody) => unknown): Promise<Answered[]> {
  const scenario: Scenario | undefined = scenarios().find((s) => s.name === name);
  assert.ok(scenario, `no scenario ${name}`);
  const adapter = await startAdapter({ api: scenario.api, now: () => NOW, maxResponseBytes: scenario.maxResponseBytes });
  try {
    const recorded: Answered[] = [];
    for (const step of scenario.steps) {
      const reply = await postResolve(adapter.base, build(step.request), { acceptGzip: true });
      const cache = reply.headers["x-cache"];
      recorded.push({ name: step.name, status: reply.status, xCache: typeof cache === "string" ? cache : null, text: reply.text });
    }
    return recorded;
  } finally {
    await adapter.close();
  }
}

/** The request of a step with the pair also in the `context`, in the given order. */
const withPairInContext = (request: ResolveRequestBody, reversed: boolean): unknown => {
  const [a, b] = boxesOf(request);
  return { ...request, context: pairsContext(reversed ? [b, a] : [a, b]) };
};

/** The request of a step with no scope: the pair only in the `context`, under this name, with its own identity. */
const contextOnlyOf = (request: ResolveRequestBody, pairName = "pair-1"): ReturnType<typeof contextRequest> => {
  const [a, b] = boxesOf(request);
  const { requestId, correlationId, ...rest } = request;
  const { scope: _scope, ...base } = rest;
  return { ...base, requestId: `ctx-${requestId}`, correlationId: `ctx-${correlationId}`, context: namedPairContext(pairName, [a, b]) };
};

describe("the context path answers each pinned one-pair scenario as the scope path does", () => {
  for (const scenario of scenarios()) {
    describe(scenario.name, () => {
      let inBoth: Answered[] = [];
      let inBothReversed: Answered[] = [];
      let alone: Answered[] = [];
      let renamed: Answered[] = [];
      before(async () => {
        inBoth = await recordWith(scenario.name, (request) => withPairInContext(request, false));
        inBothReversed = await recordWith(scenario.name, (request) => withPairInContext(request, true));
        alone = await recordWith(scenario.name, (request) => contextOnlyOf(request));
        renamed = await recordWith(scenario.name, (request) => contextOnlyOf(request, "another-pair-name"));
      });

      for (const step of scenario.steps) {
        const pinned = fixture(step.name);
        const at = (recorded: Answered[]): Answered => {
          const found = recorded.find((r) => r.name === step.name);
          assert.ok(found, `${step.name} was not answered`);
          assert.equal(found.status, 200, `${step.name}: expected HTTP 200, got ${found.status}: ${found.text.slice(0, 200)}`);
          return found;
        };
        const body = (recorded: Answered[]): unknown => JSON.parse(at(recorded).text);

        it(`${step.name}: the pair in scope and in the context: the pinned scope answer, the same body and the same X-Cache`, () => {
          assert.deepEqual(body(inBoth), pinned.body);
          assert.equal(at(inBoth).xCache, pinned.xCache);
        });

        it(`${step.name}: the pair in scope and, reversed, in the context: the pinned scope answer, the same body and the same X-Cache`, () => {
          assert.deepEqual(body(inBothReversed), pinned.body);
          assert.equal(at(inBothReversed).xCache, pinned.xCache);
        });

        it(`${step.name}: the pair in the context alone: the scope answer with its own identity, entities [] (none on unavailable), no hint and no ref, and the same X-Cache`, () => {
          const request = contextOnlyOf(step.request);
          assert.deepEqual(body(alone), withoutScope(pinned.body as ResolveResponseBody, request));
          assert.equal(at(alone).xCache, pinned.xCache);
        });

        it(`${step.name}: the pair under another name in the context alone gives the same answer: the name is neither part of the answer nor of the cache key`, () => {
          const request = contextOnlyOf(step.request, "another-pair-name");
          assert.deepEqual(body(renamed), withoutScope(pinned.body as ResolveResponseBody, request));
          assert.equal(at(renamed).xCache, pinned.xCache);
          assert.deepEqual(body(renamed), body(alone), "the same answer as under the name pair-1, identity included");
        });
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// One cache for both kinds of request
// ---------------------------------------------------------------------------------------------------------------

type Kind = "scope" | "context";

/** The X-Cache header of an answer that must be HTTP 200 (a request the adapter cannot read has none). */
function cacheOf(reply: Reply): string | undefined {
  assert.equal(reply.status, 200, `expected HTTP 200, got ${reply.status}: ${reply.text.slice(0, 200)}`);
  const header = reply.headers["x-cache"];
  return typeof header === "string" ? header : undefined;
}

/** A request for the pair in the given order, in the way this kind of request names it. */
function requestFor(kind: Kind, boxes: readonly string[], options: { mode?: "cached-ok" | "fresh-required"; id?: string } = {}) {
  const identity = { requestId: `req-${options.id ?? kind}`, correlationId: `corr-${options.id ?? kind}` };
  const mode = options.mode ?? "cached-ok";
  return kind === "scope" ? resolveRequest(boxes, { ...identity, mode }) : contextOnly([boxes], { ...identity, mode });
}

const both: Array<[Kind, Kind]> = [
  ["scope", "context"],
  ["context", "scope"],
];

describe("a pair built by one kind of request serves the other, under one ordered exact-case key", () => {
  for (const [first, second] of both) {
    it(`${first} then ${second}, cached-ok: the second is answered from the cache with no Episteme call and the same knowledge`, async () => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW });
      try {
        const built = await postResolve(s.base, requestFor(first, SPE));
        assert.equal(cacheOf(built), "MISS");
        const before = api.calls.length;
        const reply = await postResolve(s.base, requestFor(second, SPE));
        assert.equal(cacheOf(reply), "HIT");
        assert.deepEqual(api.calls.slice(before), [], "no Episteme call");
        assert.deepEqual(okBody(reply).knowledge, okBody(built).knowledge);
        assert.deepEqual(okBody(reply).kpVersion, okBody(built).kpVersion);
        assert.equal(okBody(reply).status, "ok");
      } finally {
        await s.close();
      }
    });

    it(`${first} then ${second}, fresh-required: one probe call, then the cache`, async () => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW });
      try {
        assert.equal(okBody(await postResolve(s.base, requestFor(first, SPE, { mode: "fresh-required" }))).status, "ok");
        const before = api.calls.length;
        const reply = await postResolve(s.base, requestFor(second, SPE, { mode: "fresh-required" }));
        assert.equal(okBody(reply).status, "ok");
        assert.equal(cacheOf(reply), "HIT");
        assert.deepEqual(api.calls.slice(before), [`device:${SPE[0]}`], "the probe, the lookup of the first box, and nothing else");
      } finally {
        await s.close();
      }
    });

    it(`${first} then ${second}, the reversed first pair is another key: it builds again, in its own order, and each is then answered from its own entry`, async () => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW });
      try {
        assert.equal(cacheOf(await postResolve(s.base, requestFor(first, SPE))), "MISS");
        const reversed = [SPE[1], SPE[0]];
        const built = await postResolve(s.base, requestFor(second, reversed));
        assert.equal(cacheOf(built), "MISS", "the key is the ordered pair, so the reversed pair is not served from the first");
        assert.deepEqual(sourceOrder(okBody(built)), reversed, "and it is built in its own order");
        assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "two builds of the pair");
        const before = api.calls.length;
        assert.equal(cacheOf(await postResolve(s.base, requestFor(second, reversed))), "HIT");
        assert.equal(cacheOf(await postResolve(s.base, requestFor(first, SPE))), "HIT");
        assert.deepEqual(api.calls.slice(before), [], "each ordered pair has its own entry");
      } finally {
        await s.close();
      }
    });

    it(`${first} then ${second}, names in another letter case are other names: Episteme is asked for them exactly, and the cached pair is not used`, async () => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW });
      try {
        assert.equal(okBody(await postResolve(s.base, requestFor(first, SPE))).status, "ok");
        const lower = SPE.map((name) => name.toLowerCase());
        const reply = await postResolve(s.base, requestFor(second, lower));
        assert.equal(okBody(reply).status, "not-found", "Episteme matches names exactly");
        assert.equal(api.countCalls(`device:${lower[0]}`), 1, "the lower-case name was looked up as given");
      } finally {
        await s.close();
      }
    });

    it(`a failed ${first} request is not cached: the next ${second} request builds, and a failure at a later step is not cached either`, async () => {
      for (const [prefix, label] of [
        ["", "every call fails"],
        ["nb:", "the graph reads fail after the lookups"],
      ] as const) {
        const { api } = speSite();
        const s = await startAdapter({ api, now: () => NOW });
        try {
          api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."), prefix);
          const failed = okBody(await postResolve(s.base, requestFor(first, SPE)));
          assert.equal(failed.status, "unavailable", label);
          api.recover();
          const lookups = api.countCalls(`device:${SPE[0]}`);
          const reply = await postResolve(s.base, requestFor(second, SPE));
          assert.equal(okBody(reply).status, "ok", label);
          assert.equal(cacheOf(reply), "MISS", `${label}: nothing was cached`);
          assert.equal(api.countCalls(`device:${SPE[0]}`), lookups + 1, `${label}: the pair is built again`);
        } finally {
          await s.close();
        }
      }
    });

    it(`${first} then ${second}, a pair that grounds as not-found is not cached: the next request looks it up again`, async () => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW });
      try {
        const missing = [SPE[0], MISSING];
        assert.equal(okBody(await postResolve(s.base, requestFor(first, missing))).status, "not-found");
        const before = api.countCalls(`device:${MISSING}`);
        assert.equal(okBody(await postResolve(s.base, requestFor(second, missing))).status, "not-found");
        assert.equal(api.countCalls(`device:${MISSING}`), before + 1);
      } finally {
        await s.close();
      }
    });

    it(`${first} then ${second}, over the size cap: the fixed response-too-large answer keeps the X-Cache of its lookup, MISS then HIT`, async () => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW, maxResponseBytes: 1_000 });
      try {
        const cold = await postResolve(s.base, requestFor(first, SPE));
        assert.equal(okBody(cold).issues?.[0]?.code, "response-too-large");
        assert.equal(cacheOf(cold), "MISS");
        const warm = await postResolve(s.base, requestFor(second, SPE));
        assert.equal(okBody(warm).issues?.[0]?.code, "response-too-large");
        assert.equal(cacheOf(warm), "HIT", "the knowledge the first request looked up and cached");
      } finally {
        await s.close();
      }
    });
  }

  it("the cache key is the pair, not the context or the pair's name: another context naming the same pair under another name, with other ignored members, is answered from the cache", async () => {
    const { api } = speSite();
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const one = contextRequest({ targets: { maxDowntimeMinutes: 15 }, constraints: { boxPairs: { "pair-1": [...SPE] }, priority: "high" } }, { mode: "cached-ok" });
      const other = contextRequest({ preferences: { strategy: "phased" }, constraints: { boxPairs: { "another-pair-name": [...SPE] } } }, { mode: "cached-ok", requestId: "req-other" });
      assert.equal(cacheOf(await postResolve(s.base, one)), "MISS");
      const before = api.calls.length;
      const reply = await postResolve(s.base, other);
      assert.equal(okBody(reply).requestId, "req-other");
      assert.equal(cacheOf(reply), "HIT");
      assert.deepEqual(api.calls.slice(before), []);
    } finally {
      await s.close();
    }
  });

  it("a stored pair is eligible only as the freshness rules say: a cached-ok request with maxAgeSeconds 0 builds again, for either kind", async () => {
    for (const [first, second] of both) {
      const { api } = speSite();
      let now = NOW.getTime();
      const s = await startAdapter({ api, now: () => new Date(now) });
      try {
        assert.equal(cacheOf(await postResolve(s.base, requestFor(first, SPE))), "MISS");
        now += 1_000;
        const stale = resolveRequest(SPE, { mode: "cached-ok", maxAgeSeconds: 0 });
        const request = second === "scope" ? stale : contextOnly([SPE], { mode: "cached-ok", maxAgeSeconds: 0 });
        assert.equal(cacheOf(await postResolve(s.base, request)), "MISS", `${first} then ${second}`);
      } finally {
        await s.close();
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A build in flight is shared too
// ---------------------------------------------------------------------------------------------------------------

describe("a build in flight for the pair is joined by the other kind of request, where a scope request would join it", () => {
  for (const [first, second] of both) {
    it(`${first} starts the build, then a cached-ok ${second} request joins it: one build, and the second is answered HIT when it ends`, async () => {
      const api = speSite().api;
      api.holding = true;
      const clock = countingClock();
      const s = await startAdapter({ api, now: clock.now, budgetMs: 5_000 });
      let started: Promise<Reply> | undefined;
      let joined: Promise<Reply> | undefined;
      try {
        started = postResolve(s.base, requestFor(first, SPE));
        await untilBuilding(api, tracked(started));
        api.holding = false;
        const reads = clock.reads();
        joined = postResolve(s.base, requestFor(second, SPE, { id: `${second}-join` }));
        assert.ok(await waitFor(() => clock.reads() > reads, 2_000), "the second request reached the resolver while the build was in flight");
        await turn();
        api.release();
        const [a, b] = [await started, await joined];
        assert.equal(okBody(a).status, "ok");
        assert.equal(okBody(b).status, "ok");
        assert.equal(cacheOf(a), "MISS");
        assert.equal(cacheOf(b), "HIT");
        assert.equal(api.countCalls(`device:${SPE[0]}`), 1, "one build for both requests");
        assert.deepEqual(okBody(b).knowledge, okBody(a).knowledge);
      } finally {
        api.holding = false;
        api.release();
        await started?.catch(() => undefined);
        await joined?.catch(() => undefined);
        await s.close();
      }
    });

    it(`${first} starts the build, then a fresh-required ${second} request whose probe names the same dated graph joins it: the probe and no second build`, async () => {
      const api = speSite().api;
      api.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer and name the graph; the graph reads are held
      const s = await startAdapter({ api, now: () => NOW, budgetMs: 5_000 });
      let started: Promise<Reply> | undefined;
      let joined: Promise<Reply> | undefined;
      try {
        started = postResolve(s.base, requestFor(first, SPE));
        await untilBuilding(api, tracked(started));
        api.holdWhen = undefined;
        const before = api.calls.length;
        joined = postResolve(s.base, requestFor(second, SPE, { mode: "fresh-required", id: `${second}-fresh` }));
        assert.ok(await waitFor(() => api.calls.length > before, 2_000), "the fresh request made its probe");
        await turn();
        assert.deepEqual(api.calls.slice(before), [`device:${SPE[0]}`], "one probe call and nothing else: it joined the build");
        api.release();
        const [a, b] = [await started, await joined];
        assert.equal(okBody(a).status, "ok");
        assert.equal(okBody(b).status, "ok");
        assert.equal(cacheOf(b), "HIT");
        assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "one lookup of the build and one probe");
      } finally {
        api.holdWhen = undefined;
        api.release();
        await started?.catch(() => undefined);
        await joined?.catch(() => undefined);
        await s.close();
      }
    });
  }

  it("the same holds for an ASR 9010 pair: scope starts the build and a context request joins it", async () => {
    const api: FakeApi = lpeSite().api;
    api.holding = true;
    const clock = countingClock();
    const s = await startAdapter({ api, now: clock.now, budgetMs: 5_000 });
    let started: Promise<Reply> | undefined;
    let joined: Promise<Reply> | undefined;
    try {
      started = postResolve(s.base, requestFor("scope", ASR));
      await untilBuilding(api, tracked(started));
      api.holding = false;
      const reads = clock.reads();
      joined = postResolve(s.base, requestFor("context", ASR, { id: "ctx-join" }));
      assert.ok(await waitFor(() => clock.reads() > reads, 2_000));
      await turn();
      api.release();
      const [a, b] = [await started, await joined];
      assert.deepEqual([okBody(a).status, okBody(b).status], ["ok", "ok"]);
      assert.equal(cacheOf(b), "HIT");
      assert.equal(api.countCalls(`device:${ASR[0]}`), 1);
      assert.deepEqual(echoOf(okBody(b)), echoOf(requestFor("context", ASR, { id: "ctx-join" })));
    } finally {
      api.holding = false;
      api.release();
      await started?.catch(() => undefined);
      await joined?.catch(() => undefined);
      await s.close();
    }
  });
});
