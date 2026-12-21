// What POST /intelligence/v1/knowledge answers for a request that carries the intent's `context` (Intelligence Adapter
// Contract v1, sections 4 and 5, and Appendix C; PRD AD-43 and The context path; issues 14 and 22). A binding with
// `acceptsContext` sends the whole `context`, and `scope` is then optional. The adapter reads the one box pair from
// `context.constraints.boxPairs`, an object with exactly one member (the pair's name) whose value is two strings, and no
// other member, before any Episteme call: a context it cannot read, a list of pairs included, is a 400 that names the
// path and quotes no value and not the pair's name; a pair whose names are not two device names is `invalid-box-id`; the
// one pair that scope or the context names is built through the same pipeline as a scope request; a context pair that
// is another pair than a scope device pair's is `entity-limit` with no `ref`, the scope pair is built and its knowledge
// withheld, and the context's pair is never looked up. With no scope entity the answer has `entities: []`, and an issue
// about a pair that no scope entity names has no `ref`. The boundary cases of the 64 KiB limit are in memory at the
// end. Every test runs the real server over the in-memory Episteme of helpers.ts. What scope-only requests answer is
// pinned in one-pair-characterisation.test.ts and contract-entities.test.ts, and the parity of the two paths is in
// context-parity.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { upstream } from "../src/errors.ts";
import {
  assertProblem,
  echoOf,
  locationEntity,
  okBody,
  pairEntity,
  postResolve,
  resolveRequest,
  ROUTE,
  send,
  startAdapter,
} from "./contract-helpers.ts";
import {
  ASR,
  type Asked,
  ask,
  assertAnswer,
  assertKnowledgeFree,
  type ContextRequestOptions,
  contextOfBytes,
  contextOnly,
  contextRequest,
  type Entity,
  FILLERS,
  type Filler,
  issueKeys,
  issuesWith,
  listContext,
  MISSING,
  NOW,
  namedPairContext,
  type Pair,
  pairsContext,
  post,
  resolvedResult,
  resultFor,
  SPE,
  sourceOrder,
  stringValues,
  twoSites,
  withoutScope,
  xCacheOf,
} from "./context-helpers.ts";
import { FakeApi, IN_SERVICE, lpeSite, spe, speSite, thing } from "./helpers.ts";

/** The same pair the other way round. */
const REVERSED: Pair = [SPE[1], SPE[0]];
/** A third pair at the SPE site: named only to be refused, never looked up in a test that names it. */
const THIRD: Pair = ["S3NR-SPE-203", "S3NR-SPE-206"];
/** A pair name no answer, log or 400 may carry: it matches the pattern of a pair's name, so a request with it is valid. */
const PAIR_NAME_MARK = "ZZPAIR-NAME-Q7X";
/** A text that no `400` detail may quote. */
const VALUE = "ZZ-private-value-0001";

const spePair = (): FakeApi => speSite().api;
const asrPair = (): FakeApi => lpeSite().api;

/** The SPE site with one more SPE at another site (S5SA), so a pair across two sites exists. */
function farSite(): FakeApi {
  const { api } = speSite();
  const far = spe("sha256:f201", "S5SA-SPE-201", IN_SERVICE);
  api.addDevice(far);
  api.link(far, "NodeCode", [thing("sha256:0c02", "NodeCode", "S5SA")]);
  return api;
}

/** The SPE site where the planned device S3NR-AST-310 is at the site too: a box of a kind the adapter does not take. */
function kindSite(): FakeApi {
  const site = speSite();
  site.api.link(site.ast, "NodeCode", [site.node]);
  return site.api;
}

/** The answer a scope request for the pair gets from a fresh adapter: its body, its X-Cache and the Episteme calls it made. */
const scopeAnswer = (site: () => FakeApi, boxes: readonly string[], options: ContextRequestOptions = {}) =>
  ask(site(), resolveRequest(boxes, { requestId: "req-scope-ref", correlationId: "corr-scope-ref", ...options }));

// ---------------------------------------------------------------------------------------------------------------
// What is a 400
// ---------------------------------------------------------------------------------------------------------------

describe("a context the adapter cannot read is a 400 that names the path and quotes no value, with no Episteme call", () => {
  // The exact details of design section 2.1: each names a path and quotes no value and not the pair's name.
  const CONTEXT_OBJECT = "context must be an object.";
  const CONSTRAINTS_OBJECT = "context.constraints must be an object.";
  const BOX_PAIRS_OBJECT = "context.constraints.boxPairs must be an object.";
  const ONE_PAIR = "context.constraints.boxPairs must hold exactly one pair.";
  const PAIR_NAME_FORM =
    "The name of the pair in context.constraints.boxPairs must be 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.";
  const PAIR_VALUE_FORM = "The pair in context.constraints.boxPairs must be an array of two strings.";

  const boxPairs = (value: unknown) => ({ constraints: { boxPairs: value } });
  /** `boxPairs` with one member named `pair-1` and this value. */
  const named = (value: unknown) => boxPairs({ "pair-1": value });
  /** The context with one pair under this name: only the name is wrong. */
  const nameIs = (pairName: string) => namedPairContext(pairName, SPE);

  const CASES: Array<[string, unknown, string]> = [
    ["a context that is a string", VALUE, CONTEXT_OBJECT],
    ["a context that is null", null, CONTEXT_OBJECT],
    ["a context that is a number", 42, CONTEXT_OBJECT],
    ["a context that is an array", [VALUE], CONTEXT_OBJECT],
    ["an empty context", {}, CONSTRAINTS_OBJECT],
    ["no constraints, other members only", { targets: { maxDowntimeMinutes: 15 }, preferences: { note: VALUE } }, CONSTRAINTS_OBJECT],
    ["constraints that is a string", { constraints: VALUE }, CONSTRAINTS_OBJECT],
    ["constraints that is null", { constraints: null }, CONSTRAINTS_OBJECT],
    ["constraints that is a number", { constraints: 7 }, CONSTRAINTS_OBJECT],
    ["constraints that is an array", { constraints: [[...SPE]] }, CONSTRAINTS_OBJECT],
    ["no boxPairs, other constraints only", { constraints: { priority: VALUE } }, BOX_PAIRS_OBJECT],
    ["boxPairs that is null", boxPairs(null), BOX_PAIRS_OBJECT],
    ["boxPairs that is a string", boxPairs(VALUE), BOX_PAIRS_OBJECT],
    ["boxPairs that is a number", boxPairs(3), BOX_PAIRS_OBJECT],
    ["boxPairs that is an empty array", boxPairs([]), BOX_PAIRS_OBJECT],
    // the named form: the shape of boxPairs
    ["boxPairs that is a list of one pair, the form of v2.0.0", listContext(SPE), BOX_PAIRS_OBJECT],
    ["boxPairs that is a list of two pairs", listContext(SPE, ASR), BOX_PAIRS_OBJECT],
    ["boxPairs that is an empty object", boxPairs({}), ONE_PAIR],
    ["boxPairs with two named pairs", pairsContext(SPE, ASR), ONE_PAIR],
    ["boxPairs with the same pair under two names", pairsContext(SPE, SPE), ONE_PAIR],
    // the name of the one pair
    ["a pair named with 2 characters", nameIs("ab"), PAIR_NAME_FORM],
    ["a pair named with 65 characters", nameIs("a".repeat(65)), PAIR_NAME_FORM],
    ["a pair name that starts with an underscore", nameIs("_pair-1"), PAIR_NAME_FORM],
    ["a pair name that starts with a dot", nameIs(".pair-1"), PAIR_NAME_FORM],
    ["a pair name that starts with a dash", nameIs("-pair-1"), PAIR_NAME_FORM],
    ["a pair name with a space", nameIs("pair 1"), PAIR_NAME_FORM],
    ["a pair name with a slash", nameIs("pair/1"), PAIR_NAME_FORM],
    ["a pair name with a non-ASCII letter", nameIs("pairé-1"), PAIR_NAME_FORM],
    ["a pair name that ends with a line feed", nameIs("pair-1\n"), PAIR_NAME_FORM],
    ["a pair with an empty name", nameIs(""), PAIR_NAME_FORM],
    // the value under pair-1
    ["the pair is a string", named(VALUE), PAIR_VALUE_FORM],
    ["the pair is null", named(null), PAIR_VALUE_FORM],
    ["the pair is an object", named({ a: SPE[0], b: SPE[1] }), PAIR_VALUE_FORM],
    ["a pair of one name", named([SPE[0]]), PAIR_VALUE_FORM],
    ["a pair of no names", named([]), PAIR_VALUE_FORM],
    ["a pair of three names", named([SPE[0], SPE[1], VALUE]), PAIR_VALUE_FORM],
    ["a pair with a name that is a number", named([SPE[0], 202]), PAIR_VALUE_FORM],
    ["a pair with a name that is null", named([SPE[0], null]), PAIR_VALUE_FORM],
    ["a pair with a name that is an array", named([SPE[0], [SPE[1]]]), PAIR_VALUE_FORM],
    ["a pair with a name that is an object", named([SPE[0], { id: SPE[1] }]), PAIR_VALUE_FORM],
  ];

  /** The member names of `boxPairs`, when it is an object: names are not values, so `stringValues` does not see them. */
  function pairNamesOf(context: unknown): string[] {
    const member = (value: unknown, key: string): unknown =>
      typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
    const pairs = member(member(context, "constraints"), "boxPairs");
    return typeof pairs === "object" && pairs !== null && !Array.isArray(pairs) ? Object.keys(pairs) : [];
  }

  for (const [variant, entities] of [
    ["no scope", undefined],
    ["a valid scope entity beside it", [pairEntity("s1", SPE)]],
  ] as const) {
    for (const [what, context, detail] of CASES) {
      it(`${what} (${variant}): 400, the exact detail names the path, quotes no value and no pair name, and Episteme is not called`, async () => {
        const api = spePair();
        const { reply } = await post(api, contextRequest(context, entities === undefined ? {} : { entities: entities.slice() }));
        const problem = assertProblem(reply, 400);
        assert.equal(problem.detail, detail, `the detail of what cannot be read: ${JSON.stringify(problem)}`);
        for (const value of stringValues(context).filter((text) => text.length >= 4)) {
          assert.ok(!reply.text.includes(value), `the 400 body quotes a value from the context: ${value}`);
        }
        for (const pairName of pairNamesOf(context).filter((text) => text.length >= 4)) {
          for (const spelled of [pairName, pairName.trim(), JSON.stringify(pairName).slice(1, -1)]) {
            assert.ok(!reply.text.includes(spelled), `the 400 body quotes the name of a pair: ${JSON.stringify(pairName)}`);
          }
        }
        assert.deepEqual(api.calls, [], "a rejected request must not reach Episteme");
      });
    }
  }
});

describe("a request with neither a context nor scope entities is a 400, and so is a scope with no entities (unchanged by the context path)", () => {
  it("neither a context nor a scope", async () => {
    const api = spePair();
    const { scope: _scope, ...none } = resolveRequest([], {});
    assertProblem((await post(api, none)).reply, 400);
    assert.deepEqual(api.calls, []);
  });

  for (const [what, scope] of [
    ["a scope with no entities member", {}],
    ["a scope with an empty entities array", { entities: [] }],
    ["a scope that is not an object", "s1"],
    ["a scope whose entity breaks the request schema (an empty members array)", { entities: [{ ref: "s1", kind: "device-pair", role: "migration-source", members: [] }] }],
  ] as const) {
    for (const [beside, context] of [
      ["no context", undefined],
      ["a valid context", pairsContext(SPE)],
    ] as const) {
      it(`${what}, beside ${beside}: 400, and Episteme is not called`, async () => {
        const api = spePair();
        const request = { ...resolveRequest(SPE), scope, ...(context === undefined ? {} : { context }) };
        assertProblem((await post(api, request)).reply, 400);
        assert.deepEqual(api.calls, [], "a rejected request must not reach Episteme");
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// What is read
// ---------------------------------------------------------------------------------------------------------------

describe("the adapter reads constraints.boxPairs and no other member of the context or of constraints", () => {
  const ODD: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["targets that is a string", { targets: "none" }, {}],
    ["targets and preferences of every shape", { targets: null, preferences: [1, "a", null, [], {}, [[]]], priority: 7 }, {}],
    ["an empty member name and a member named like a number", { "": 1, "42": { "": [] } }, {}],
    ["constraints members of every shape beside boxPairs", {}, { priority: "high", deadline: null, notes: { deep: [[["x"]]] }, retries: -1 }],
    [
      "malformed pair lists under other members, which are never read",
      { targets: { boxPairs: [["x y", "z"]] }, preferences: { constraints: { boxPairs: "not a list" } } },
      { altPairs: [[1, 2, 3]], boxPairsBackup: "x", BOXPAIRS: [[]] },
    ],
    ["a deeply nested ignored member", { deep: Array.from({ length: 40 }).reduce<unknown>((inner) => [inner], "bottom") }, {}],
    ["a large ignored member", { blob: "y".repeat(50_000) }, {}],
  ];
  for (const [what, extra, inConstraints] of ODD) {
    it(`${what}: ignored, and the answer is the one a scope request for the pair gets`, async () => {
      const alone = await scopeAnswer(spePair, SPE);
      const context = { ...extra, constraints: { boxPairs: { "pair-1": [...SPE] }, ...inConstraints } };
      const answer = await ask(spePair(), contextRequest(context, { requestId: "req-ctx-odd", correlationId: "corr-ctx-odd" }));
      assertAnswer(answer);
      assert.equal(answer.body.status, "ok");
      assert.deepEqual(answer.body, withoutScope(alone.body, answer.request));
      assert.deepEqual(answer.api.calls, alone.api.calls, "the same Episteme calls as a scope request");
      assert.equal(xCacheOf(answer), xCacheOf(alone));
    });
  }

  it("pairs named only in members the adapter does not read are never asked of Episteme", async () => {
    const api = twoSites();
    const context = {
      constraints: { boxPairs: { "pair-1": [...SPE] }, extraPairs: { "pair-2": [...ASR] } },
      targets: { boxPairs: { "pair-3": [...ASR] } },
      preferences: { constraints: { boxPairs: { "pair-4": [...ASR] } } },
    };
    const answer = await ask(api, contextRequest(context));
    assertAnswer(answer);
    assert.equal(answer.body.status, "ok", "the one pair of the member the adapter reads, and no other");
    assert.equal(api.countCalls(`device:${ASR[0]}`) + api.countCalls(`device:${ASR[1]}`), 0);
  });

  it("a member named __proto__ is not constraints: a context with no own constraints member is a 400", async () => {
    const api = spePair();
    const { scope: _scope, ...base } = resolveRequest(SPE, {});
    const body = `${JSON.stringify(base).slice(0, -1)},"context":{"__proto__":{"constraints":{"boxPairs":{"pair-1":["${SPE[0]}","${SPE[1]}"]}}}}}`;
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const reply = await send(s.base, ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.match(String(assertProblem(reply, 400).detail), /context\.constraints/);
      assert.deepEqual(api.calls, []);
    } finally {
      await s.close();
    }
  });

  for (const [what, pairName] of [
    ["a pair named with 3 characters", "abc"],
    ["a pair named with 64 characters", `a${"b".repeat(63)}`],
    ["a pair name with dots, underscores, dashes and capitals", "A1.b_c-D"],
  ] as const) {
    it(`${what}: read, and the answer is the one a scope request for the pair gets`, async () => {
      const alone = await scopeAnswer(spePair, SPE);
      const answer = await ask(spePair(), contextRequest(namedPairContext(pairName, SPE), { requestId: "req-ctx-name", correlationId: "corr-ctx-name" }));
      assertAnswer(answer);
      assert.equal(answer.body.status, "ok");
      assert.deepEqual(answer.body, withoutScope(alone.body, answer.request));
      assert.deepEqual(answer.api.calls, alone.api.calls, "the same Episteme calls as a scope request");
      assert.equal(xCacheOf(answer), xCacheOf(alone));
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------

describe("a pair whose names are not two device names is invalid-box-id, in fixed text that names the path and quotes no name", () => {
  /** The whole fixed text: it names the path, has no position, and quotes no box name and not the pair's name. */
  const INVALID_TEXT =
    "The box pair in context.constraints.boxPairs needs two different box names, each of 3 to 64 letters, digits, dots, " +
    "dashes and underscores starting with a letter or digit, so it is not looked up.";
  /** A bad context pair for the tests that put it beside a good scope pair. */
  const BAD_PAIR: Pair = ["S3NR SPE 201", SPE[1]];

  const BAD: Array<[string, readonly [string, string]]> = [
    ["a name with a space", ["S3NR SPE 201", SPE[1]]],
    ["a name of 2 characters", ["ab", SPE[1]]],
    ["a name of 65 characters", [SPE[0], "a".repeat(65)]],
    ["a name with a path in it", [SPE[0], "../../etc/passwd"]],
    ["a name starting with a dash", ["-S3NR-SPE-201", SPE[1]]],
    ["a name with a non-ASCII letter", ["S3NR-SPE-2é1", SPE[1]]],
    ["a name with a line break", ["S3NR-SPE-201\n", SPE[1]]],
    ["both names empty", ["", ""]],
    ["a name of 10,000 characters", [SPE[0], "a".repeat(10_000)]],
    ["one box twice", [SPE[0], SPE[0]]],
    ["one box twice with its letter case changed", [SPE[0], SPE[0].toLowerCase()]],
    ["one box twice with the case of its site code changed", [SPE[0], SPE[0].replace("S3NR", "s3nr")]],
  ];
  for (const [what, pair] of BAD) {
    it(`${what}: HTTP 200, needs-enrichment, no entity result, one invalid-box-id issue with no ref, and no Episteme call`, async () => {
      const answer = await ask(spePair(), contextRequest(namedPairContext(PAIR_NAME_MARK, pair)));
      assertAnswer(answer);
      assert.equal(answer.body.status, "needs-enrichment");
      assert.deepEqual(answer.body.entities, [], "no scope entity, so no entity result");
      assert.equal(Object.hasOwn(answer.body, "unresolved"), false, "a refusal with no ref has no hint");
      assertKnowledgeFree(answer);
      const [issue, ...more] = answer.body.issues ?? [];
      assert.equal(more.length, 0, `exactly one issue: ${JSON.stringify(answer.body.issues)}`);
      assert.equal(issue?.code, "invalid-box-id");
      assert.equal(issue?.ref, undefined, "no ref: no scope entity names the pair");
      assert.ok(typeof issue?.message === "string" && issue.message.length > 0, "the issue says why");
      for (const name of pair.filter((text) => text.trim().length >= 3)) {
        assert.ok(!JSON.stringify(issue).includes(name.trim()), `the issue quotes a name from the request: ${name}`);
      }
      assert.ok(!answer.reply.text.includes(PAIR_NAME_MARK), "the answer quotes the name of the pair");
      assert.ok(!JSON.stringify(answer.logs).includes(PAIR_NAME_MARK), "a log line carries the name of the pair");
      assert.deepEqual(answer.api.calls, [], "a pair that is not two device names never reaches Episteme");
    });
  }

  it("the text is fixed, with no position: other bad names and any pair name read the same", async () => {
    const issuesOf = async (pairName: string, pair: Pair) =>
      (await ask(spePair(), contextRequest(namedPairContext(pairName, pair)))).body.issues ?? [];
    const first = await issuesOf("pair-1", ["bad name one", "bad name two"]);
    const second = await issuesOf("another-pair-name", ["another bad", "other bad"]);
    const third = await issuesOf(PAIR_NAME_MARK, ["x", "y"]);
    for (const issues of [first, second, third]) {
      assert.deepEqual(
        issues.map((issue) => issue.message),
        [INVALID_TEXT],
        "one issue, with this exact text",
      );
      assert.doesNotMatch(String(issues[0]?.message), /\[\d+\]/, "no position of the pair");
    }
  });

  it("a bad context pair beside a good scope pair: the scope pair is built, and the answer is needs-enrichment with no knowledge", async () => {
    const alone = await scopeAnswer(spePair, SPE);
    const answer = await ask(spePair(), contextRequest(pairsContext(BAD_PAIR), { entities: [pairEntity("s1", SPE)] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(answer.body.entities, [resolvedResult("s1", SPE)]);
    assert.deepEqual(issueKeys(answer.body), ["invalid-box-id|-|-"]);
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, alone.api.calls, "the scope pair is built as a scope request builds it: a refusal never stops its build");
  });

  it("the build the refusal did not stop fills the cache: the next scope request for the pair is answered from it", async () => {
    const api = spePair();
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const refused = contextRequest(pairsContext(BAD_PAIR), { entities: [pairEntity("s1", SPE)] });
      assert.equal(okBody(await postResolve(s.base, refused)).status, "needs-enrichment");
      const before = api.calls.length;
      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok" }));
      assert.equal(okBody(reply).status, "ok");
      assert.equal(reply.headers["x-cache"], "HIT");
      assert.deepEqual(api.calls.slice(before), [], "no Episteme call");
    } finally {
      await s.close();
    }
  });

  it("a built pair's own warnings are dropped beside a refused context pair: a truncated pair gives only the invalid-box-id issue", async () => {
    const answer = await ask(asrPair(), contextRequest(pairsContext(["S1SO E 701", ASR[1]]), { entities: [pairEntity("s1", ASR)], maxCandidates: 5 }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(issueKeys(answer.body), ["invalid-box-id|-|-"], "no truncated issue: no knowledge is sent");
    assertKnowledgeFree(answer);
  });

  it("a refused context pair beside an Episteme failure: unavailable wins, with today's shape and the one kp-unavailable issue", async () => {
    const api = spePair();
    api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const answer = await ask(api, contextRequest(pairsContext(BAD_PAIR), { entities: [pairEntity("s1", SPE)] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "unavailable");
    assert.deepEqual(issueKeys(answer.body), ["kp-unavailable|-|-"], "one envelope issue, as for a scope request");
    assert.ok(api.calls.length > 0, "the scope pair was looked up");
  });

  it("a scope entity with a bad name beside a good context pair: its own invalid-box-id with its ref, the pair built and withheld", async () => {
    const alone = await scopeAnswer(spePair, SPE);
    const answer = await ask(spePair(), contextRequest(pairsContext(SPE), { entities: [pairEntity("s0", ["S3NR SPE 201", SPE[1]])] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(answer.body.entities, [{ ref: "s0", resolution: "needs-enrichment" }]);
    assert.deepEqual(issueKeys(answer.body), ["invalid-box-id|s0|-"]);
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, alone.api.calls, "the context pair is built");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// One pair, named in scope, in the context, or in both
// ---------------------------------------------------------------------------------------------------------------

describe("one pair named in scope and in the context is one pair, built as a scope request builds it", () => {
  interface Case {
    what: string;
    entities?: Entity[];
    pairs: Pair[];
    /** The pair as the scope entity gives it: it sets the lookup, cache and resource order. */
    first: Pair;
    /** The entity results: each scope entity's ref with its members in its own request order. */
    results: Array<[string, Pair]>;
  }
  const CASES: Case[] = [
    { what: "scope A/B, context A/B", entities: [pairEntity("s1", SPE)], pairs: [SPE], first: SPE, results: [["s1", SPE]] },
    { what: "scope A/B, context B/A", entities: [pairEntity("s1", SPE)], pairs: [REVERSED], first: SPE, results: [["s1", SPE]] },
    { what: "scope B/A, context A/B", entities: [pairEntity("s1", REVERSED)], pairs: [SPE], first: REVERSED, results: [["s1", REVERSED]] },
  ];
  for (const c of CASES) {
    it(`${c.what}: one build in the first pair's order, one result per scope entity with its members in its own order, and the scope answer's knowledge`, async () => {
      const alone = await scopeAnswer(spePair, c.first);
      const request = contextRequest(pairsContext(...c.pairs), { ...(c.entities === undefined ? {} : { entities: c.entities }) });
      const answer = await ask(spePair(), request);
      assertAnswer(answer);
      assert.deepEqual(answer.body, {
        ...alone.body,
        ...echoOf(request),
        entities: c.results.map(([ref, boxes]) => resolvedResult(ref, boxes)),
      });
      assert.deepEqual(sourceOrder(answer.body), [...c.first], "the old boxes follow the scope entity's order");
      assert.equal(xCacheOf(answer), "MISS");
      assert.deepEqual(answer.api.calls, alone.api.calls, "one build, with the first pair's lookup order");
    });
  }

  it("an issue about the pair carries the ref of the scope entity that names it", async () => {
    const request = contextRequest(pairsContext(SPE), { entities: [pairEntity("s1", REVERSED)] });
    request.knowledgeRequired = [...request.knowledgeRequired, "sla"];
    const answer = await ask(spePair(), request);
    assertAnswer(answer);
    assert.equal(answer.body.status, "partial");
    assert.deepEqual(issueKeys(answer.body), ["unsupported-knowledge|s1|-"]);
    assert.deepEqual(answer.body.entities, [resolvedResult("s1", REVERSED)]);
  });

  it("an issue about a pair that no scope entity names has no ref", async () => {
    const request = contextOnly([SPE]);
    request.knowledgeRequired = [...request.knowledgeRequired, "sla"];
    const answer = await ask(spePair(), request);
    assertAnswer(answer);
    assert.equal(answer.body.status, "partial");
    assert.deepEqual(issueKeys(answer.body), ["unsupported-knowledge|-|-"]);
    assert.deepEqual(answer.body.entities, []);
  });

  it("a second scope entity that repeats a ref keeps duplicate-ref; the first still names the pair, and the pair is built and withheld", async () => {
    const alone = await scopeAnswer(spePair, SPE);
    const answer = await ask(spePair(), contextRequest(pairsContext(SPE), { entities: [pairEntity("s1", SPE), pairEntity("s1", REVERSED)] }));
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(answer.body.entities?.map((e) => [e.ref, e.resolution]), [["s1", "resolved"], ["s1", "needs-enrichment"]]);
    assert.deepEqual(issueKeys(answer.body), ["duplicate-ref|s1|-"]);
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, alone.api.calls, "the pair is built once");
  });

  it("without a context a second device pair is still entity-limit, even the same pair again (scope-only is unchanged)", async () => {
    const request = { ...resolveRequest(SPE), scope: { entities: [pairEntity("s1", SPE), pairEntity("s2", SPE)] } };
    const answer = await ask(spePair(), request);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(issueKeys(answer.body), ["entity-limit|s2|-"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// One pair per request: a second scope pair, or a context pair that is another pair, is entity-limit
// ---------------------------------------------------------------------------------------------------------------

describe("one pair per request: a second scope pair or another context pair is entity-limit, and the first pair is built and withheld", () => {
  /** The fixed text of the context pair's entity-limit: it names the path and quotes no box name and not the pair's name. */
  const CONTEXT_LIMIT_TEXT =
    "This adapter grounds one box pair per request, and a scope entity names another pair, so the pair in " +
    "context.constraints.boxPairs is not looked up.";

  /** The pair's knowledge is withheld: needs-enrichment, no knowledge, kpVersion, completeness or X-Cache. */
  function assertWithheld(answer: Asked): void {
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
  }

  const results = (pair: Pair) => [resolvedResult("s1", pair), { ref: "s2", resolution: "needs-enrichment" }];

  // a second scope device pair is entity-limit on the context path too, even when it names the same pair
  for (const [what, entities, contextPair, first] of [
    ["two refs naming A/B and B/A, the context naming A/B", [pairEntity("s1", SPE), pairEntity("s2", REVERSED)], SPE, SPE],
    ["two refs naming B/A and A/B, the context naming A/B", [pairEntity("s1", REVERSED), pairEntity("s2", SPE)], SPE, REVERSED],
    ["two refs naming the same A/B, the context naming B/A", [pairEntity("s1", SPE), pairEntity("s2", SPE)], REVERSED, SPE],
  ] as const) {
    it(`${what}: the second scope entity is entity-limit, the first is resolved with its members, and the pair is built once and withheld`, async () => {
      const alone = await scopeAnswer(spePair, first);
      const answer = await ask(spePair(), contextRequest(pairsContext(contextPair), { entities: entities.slice() }));
      assertWithheld(answer);
      assert.deepEqual(answer.body.entities, results(first));
      assert.deepEqual(issueKeys(answer.body), ["entity-limit|s2|-"], "the context's pair is the pair of the first scope entity: it adds no issue");
      assert.deepEqual(answer.api.calls, alone.api.calls, "one build, with the first scope pair's lookup order");
    });
  }

  it("a pair Episteme does not hold, named by two scope entities in two orders: the first gets its members, the second is entity-limit", async () => {
    const answer = await ask(
      spePair(),
      contextRequest(pairsContext([SPE[0], MISSING]), {
        entities: [pairEntity("s1", [SPE[0], MISSING]), pairEntity("s2", [MISSING, SPE[0]])],
      }),
    );
    assertAnswer(answer);
    assert.equal(answer.body.status, "not-found");
    assert.deepEqual(answer.body.entities, [
      { ref: "s1", resolution: "not-found", members: [{ id: SPE[0], resolution: "resolved" }, { id: MISSING, resolution: "not-found" }] },
      { ref: "s2", resolution: "needs-enrichment" },
    ]);
    assert.deepEqual(issueKeys(answer.body), [`box-not-found|s1|${MISSING}`, "entity-limit|s2|-"]);
    assertKnowledgeFree(answer);
  });

  // a context pair that is another pair than the scope's device pair
  it("scope SPE with context ASR: s1 resolved with its members, one entity-limit with no ref, the SPE build and no ASR call, no knowledge or X-Cache", async () => {
    const alone = await scopeAnswer(twoSites, SPE);
    const answer = await ask(twoSites(), contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", SPE)] }));
    assertWithheld(answer);
    assert.deepEqual(answer.body.entities, [resolvedResult("s1", SPE)]);
    const [issue, ...more] = answer.body.issues ?? [];
    assert.equal(more.length, 0, `exactly one issue: ${JSON.stringify(answer.body.issues)}`);
    assert.equal(issue?.code, "entity-limit");
    assert.equal(issue?.ref, undefined, "no ref: no scope entity names the context's pair");
    assert.equal(issue?.id, undefined);
    assert.equal(Object.hasOwn(answer.body, "unresolved"), false, "a refusal with no ref has no hint");
    assert.deepEqual(answer.api.calls, alone.api.calls, "the SPE pair is built as a scope request builds it");
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "the context's pair is never looked up");
  });

  it("the text is fixed and quotes no box name and not the pair's name", async () => {
    const issuesOf = async (pairName: string, pair: Pair) => {
      const answer = await ask(twoSites(), contextRequest(namedPairContext(pairName, pair), { entities: [pairEntity("s1", SPE)] }));
      assertWithheld(answer);
      // the scope entity's members name SPE in the answer; the context's pair and its name appear nowhere, and no issue names a box
      for (const name of [...pair, pairName]) assert.ok(!answer.reply.text.includes(name), `the answer quotes ${name}`);
      for (const name of SPE) assert.ok(!JSON.stringify(answer.body.issues).includes(name), `an issue quotes ${name}`);
      assert.ok(!JSON.stringify(answer.logs).includes(pairName), "a log line carries the name of the pair");
      return answer.body.issues ?? [];
    };
    for (const issues of [await issuesOf("pair-1", ASR), await issuesOf(PAIR_NAME_MARK, THIRD)]) {
      assert.deepEqual(
        issues.map((issue) => issue.message),
        [CONTEXT_LIMIT_TEXT],
        "one issue, with this exact text, whatever the pair or its name",
      );
    }
  });

  it("a context pair in another letter case is another pair, as Episteme matches names exactly", async () => {
    const lower: Pair = [SPE[0].toLowerCase(), SPE[1].toLowerCase()];
    const answer = await ask(spePair(), contextRequest(pairsContext(lower), { entities: [pairEntity("s1", SPE)] }));
    assertWithheld(answer);
    assert.deepEqual(answer.body.entities, [resolvedResult("s1", SPE)]);
    assert.deepEqual(issueKeys(answer.body), ["entity-limit|-|-"]);
  });

  it("fresh-required probes and builds the scope pair only", async () => {
    const alone = await scopeAnswer(twoSites, SPE, { mode: "fresh-required" });
    const answer = await ask(twoSites(), contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", SPE)], mode: "fresh-required" }));
    assertWithheld(answer);
    assert.deepEqual(issueKeys(answer.body), ["entity-limit|-|-"]);
    assert.deepEqual(answer.api.calls, alone.api.calls, "the probe and the build of the scope pair, as a scope request makes them");
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "no call for the context's pair");
  });

  it("a scope pair Episteme does not hold beside a context pair of another: not-found, with box-not-found for the scope entity and the context's entity-limit", async () => {
    const answer = await ask(
      twoSites(),
      contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", [SPE[0], MISSING])] }),
    );
    assertAnswer(answer);
    assert.equal(answer.body.status, "not-found", "more severe than needs-enrichment");
    assert.deepEqual(answer.body.entities, [
      { ref: "s1", resolution: "not-found", members: [{ id: SPE[0], resolution: "resolved" }, { id: MISSING, resolution: "not-found" }] },
    ]);
    assert.deepEqual(issueKeys(answer.body), [`box-not-found|s1|${MISSING}`, "entity-limit|-|-"]);
    assertKnowledgeFree(answer);
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "no call for the context's pair");
  });

  it("an Episteme failure for the scope pair: today's unavailable answer, with one kp-unavailable issue and no entity results", async () => {
    const api = twoSites();
    api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const answer = await ask(api, contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", SPE)] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "unavailable");
    assert.deepEqual(issueKeys(answer.body), ["kp-unavailable|-|-"], "one envelope issue, as for a scope request");
    assert.equal(Object.hasOwn(answer.body, "unresolved"), false);
  });

  it("the built scope pair fills the cache: the next scope request for it is answered from the cache, and the context's pair was never built", async () => {
    const api = twoSites();
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const refused = contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", SPE)] });
      assert.equal(okBody(await postResolve(s.base, refused)).status, "needs-enrichment");
      const before = api.calls.length;
      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok" }));
      assert.equal(okBody(reply).status, "ok");
      assert.equal(reply.headers["x-cache"], "HIT");
      assert.deepEqual(api.calls.slice(before), [], "no Episteme call");
      const asr = await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok" }));
      assert.equal(asr.headers["x-cache"], "MISS", "the context's pair was not built by the refused request");
    } finally {
      await s.close();
    }
  });

  it("two different scope pairs and a context naming the second: entity-limit for the second scope entity and for the context", async () => {
    const answer = await ask(twoSites(), contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", SPE), pairEntity("s2", ASR)] }));
    assertWithheld(answer);
    assert.deepEqual(answer.body.entities, results(SPE));
    assert.deepEqual(issueKeys(answer.body), ["entity-limit|-|-", "entity-limit|s2|-"]);
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "the second pair is never looked up");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A refusal or an outcome for a pair that no accepted scope entity names (rule 4)
// ---------------------------------------------------------------------------------------------------------------

describe("an outcome for a pair that no accepted scope entity names counts in the status, with an issue that has no ref", () => {
  it("a scope term beside a context pair: the term is unsupported-entity, the pair is built, and its knowledge is withheld", async () => {
    const alone = await scopeAnswer(spePair, SPE);
    const answer = await ask(spePair(), contextRequest(pairsContext(SPE), { entities: [locationEntity("e1")] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(answer.body.entities, [{ ref: "e1", resolution: "needs-enrichment" }], "a result for the scope entity only, none for the pair");
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity|e1|-"]);
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, alone.api.calls, "the refusal of the term never stops the pair's build");
  });

  it("a scope term beside a context pair Episteme does not hold: not-found, with the term's refusal and an issue with no ref", async () => {
    const answer = await ask(spePair(), contextRequest(pairsContext([SPE[0], MISSING]), { entities: [locationEntity("e1")] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "not-found", "more severe than needs-enrichment");
    assert.deepEqual(answer.body.entities, [{ ref: "e1", resolution: "needs-enrichment" }]);
    assert.deepEqual(issueKeys(answer.body), [`box-not-found|-|${MISSING}`, "unsupported-entity|e1|-"]);
    assertKnowledgeFree(answer);
  });

  it("not-found for a context pair: status not-found, entities [], one box-not-found issue with no ref and no hint", async () => {
    const answer = await ask(spePair(), contextOnly([[SPE[0], MISSING]]));
    assertAnswer(answer);
    assert.equal(answer.body.status, "not-found");
    assert.deepEqual(answer.body.entities, []);
    assert.deepEqual(issueKeys(answer.body), [`box-not-found|-|${MISSING}`]);
    assert.equal(Object.hasOwn(answer.body, "unresolved"), false);
    assertKnowledgeFree(answer);
  });

  it("not-found for the context pair beside a scope entity with bad names: still not-found, with the entity's invalid-box-id and the pair's issue", async () => {
    const answer = await ask(
      spePair(),
      contextRequest(pairsContext([SPE[0], MISSING]), { entities: [pairEntity("s0", ["bad name", SPE[1]])] }),
    );
    assertAnswer(answer);
    assert.equal(answer.body.status, "not-found");
    assert.deepEqual(answer.body.entities, [{ ref: "s0", resolution: "needs-enrichment" }]);
    assert.deepEqual(issueKeys(answer.body), [`box-not-found|-|${MISSING}`, "invalid-box-id|s0|-"]);
  });

  for (const [what, site, pair, code, id] of [
    ["boxes at different sites", farSite, [SPE[0], "S5SA-SPE-201"], "different-sites", "-"],
    ["a box of a kind the adapter does not take", kindSite, [SPE[0], "S3NR-AST-310"], "unsupported-box-kind", "S3NR-AST-310"],
  ] as const) {
    it(`needs-enrichment for a context pair (${what}): entities [], one ${code} issue with no ref, no hint, no knowledge`, async () => {
      const answer = await ask(site(), contextOnly([pair]));
      assertAnswer(answer);
      assert.equal(answer.body.status, "needs-enrichment");
      assert.deepEqual(answer.body.entities, []);
      assert.deepEqual(issueKeys(answer.body), [`${code}|-|${id}`]);
      assert.equal(Object.hasOwn(answer.body, "unresolved"), false, "no ref, so no hint");
      assertKnowledgeFree(answer);
    });
  }

  it("a context pair that needs enrichment beside a scope entity with bad names: the entity's invalid-box-id and the pair's issue", async () => {
    const answer = await ask(
      farSite(),
      contextRequest(pairsContext([SPE[0], "S5SA-SPE-201"]), { entities: [pairEntity("s0", ["bad name", SPE[1]])] }),
    );
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(answer.body.entities, [{ ref: "s0", resolution: "needs-enrichment" }]);
    assert.deepEqual(issueKeys(answer.body), ["different-sites|-|-", "invalid-box-id|s0|-"]);
  });

  it("the pair is named by a scope entity too: its issues keep that entity's ref, and the context adds none of its own", async () => {
    const answer = await ask(farSite(), contextRequest(pairsContext([SPE[0], "S5SA-SPE-201"]), { entities: [pairEntity("s1", [SPE[0], "S5SA-SPE-201"])] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(issueKeys(answer.body), ["different-sites|s1|-"]);
    assert.equal(resultFor(answer.body, "s1").resolution, "needs-enrichment");
  });

  it("no pair accepted: no Episteme call, needs-enrichment, entities [], and the refusals of the scope entities and the context", async () => {
    const answer = await ask(
      spePair(),
      contextRequest(pairsContext(["bad name", SPE[1]]), { entities: [locationEntity("e1"), pairEntity("s2", [SPE[0], SPE[0]])] }),
    );
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(issueKeys(answer.body), ["invalid-box-id|-|-", "invalid-box-id|s2|-", "unsupported-entity|e1|-"]);
    assert.deepEqual(answer.api.calls, []);
    assertKnowledgeFree(answer);
  });

  it("an Episteme failure for the pair beside a refused scope term: today's unavailable answer, with no entity results", async () => {
    const api = spePair();
    api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const answer = await ask(api, contextRequest(pairsContext(SPE), { entities: [locationEntity("e1")] }));
    assertAnswer(answer);
    assert.equal(answer.body.status, "unavailable");
    assert.deepEqual(issueKeys(answer.body), ["kp-unavailable|-|-"]);
    assert.equal(Object.hasOwn(answer.body, "unresolved"), false);
  });

  it("with no scope entity and no failure the answer has entities: [] on ok, and none on unavailable", async () => {
    const ok = await ask(spePair(), contextOnly([SPE]));
    assert.equal(ok.body.status, "ok");
    assert.deepEqual(ok.body.entities, []);
    const down = spePair();
    down.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const unavailable = await ask(down, contextOnly([SPE]));
    assert.equal(unavailable.body.status, "unavailable");
    assert.equal(Object.hasOwn(unavailable.body, "entities"), false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The 64 KiB limit, in memory
// ---------------------------------------------------------------------------------------------------------------

describe("the context's size: 65,536 bytes of compact UTF-8 JSON are read, one byte more is a 400, whatever the body looks like", () => {
  const LIMIT = 65_536;
  const FILLER_NAMES = Object.keys(FILLERS) as Filler[];

  /** Posts raw body text, as the platform's client might spell it. */
  async function postText(api: FakeApi, text: string): Promise<Awaited<ReturnType<typeof send>>> {
    const s = await startAdapter({ api, now: () => NOW });
    try {
      return await send(s.base, ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: text });
    } finally {
      await s.close();
    }
  }

  /** The text of a string with every UTF-16 code unit as a \uXXXX escape. */
  const escaped = (text: string): string => Array.from({ length: text.length }, (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");

  for (const filler of FILLER_NAMES) {
    it(`${filler} characters: exactly ${LIMIT} bytes is read, with and without scope`, async () => {
      for (const entities of [undefined, [pairEntity("s1", SPE)]]) {
        const { context } = contextOfBytes(LIMIT, filler);
        const answer = await ask(spePair(), contextRequest(context, entities === undefined ? {} : { entities }));
        assertAnswer(answer);
        assert.equal(answer.body.status, "ok", `status; issues: ${JSON.stringify(answer.body.issues)}`);
        assert.deepEqual(answer.body.entities, entities === undefined ? [] : [resolvedResult("s1", SPE)]);
        assert.ok(answer.api.calls.length > 0, "the pair was looked up");
      }
    });

    it(`${filler} characters: ${LIMIT + 1} bytes is a 400 that names the context and quotes none of it, with and without scope`, async () => {
      for (const entities of [undefined, [pairEntity("s1", SPE)]]) {
        const { context, padding } = contextOfBytes(LIMIT + 1, filler);
        const api = spePair();
        const { reply } = await post(api, contextRequest(context, entities === undefined ? {} : { entities }));
        assert.match(String(assertProblem(reply, 400).detail), /context/);
        assert.ok(!reply.text.includes(padding.slice(0, 50)), "the 400 body quotes nothing from the context");
        assert.deepEqual(api.calls, [], "no Episteme call");
      }
    });
  }

  it("a multi-byte context of 65,537 bytes has fewer than 65,536 characters, so the limit counts bytes", async () => {
    const { context, padding } = contextOfBytes(LIMIT + 1, "three-byte");
    assert.ok(JSON.stringify(context).length < LIMIT, "fewer characters than the limit, more bytes");
    assert.ok(padding.length < LIMIT);
    const { reply } = await post(spePair(), contextRequest(context));
    assert.match(String(assertProblem(reply, 400).detail), /context/);
  });

  for (const filler of FILLER_NAMES) {
    for (const [over, bytes, status] of [
      ["at the limit", LIMIT, 200],
      ["one byte over", LIMIT + 1, 400],
    ] as const) {
      it(`${filler} characters, ${over}: whitespace in the received body is not counted`, async () => {
        const { context } = contextOfBytes(bytes, filler);
        const api = spePair();
        const text = JSON.stringify(contextRequest(context), null, 8);
        assert.ok(Buffer.byteLength(text) > bytes, "the received body is larger than the limit with its whitespace");
        const reply = await postText(api, text);
        assert.equal(reply.status, status, `the answer to a pretty-printed body: ${reply.text.slice(0, 160)}`);
        if (status === 200) assert.equal(okBody(reply).status, "ok");
        else assert.match(String(assertProblem(reply, 400).detail), /context/);
      });

      it(`${filler} characters, ${over}: escapes in the received body are not counted (every character spelled as \\uXXXX)`, async () => {
        const { context, padding } = contextOfBytes(bytes, filler);
        const api = spePair();
        const plain = JSON.stringify(contextRequest(context));
        const text = plain.replace(`"padding":${JSON.stringify(padding)}`, () => `"padding":"${escaped(padding)}"`);
        assert.ok(text.length > plain.length, "the received body spells the padding with escapes");
        assert.ok(Buffer.byteLength(text) < 1_048_576, "and is still under the 1 MiB body limit");
        const reply = await postText(api, text);
        assert.equal(reply.status, status, `the answer to an escaped body: ${reply.text.slice(0, 160)}`);
        if (status === 200) assert.equal(okBody(reply).status, "ok");
        else assert.match(String(assertProblem(reply, 400).detail), /context/);
      });
    }
  }

  // The size rule is checked before the shape rule (design 2.1, rows 1 and 2), so a context that is not an object but is
  // too big gets the size detail. A string is two bytes longer than its text (the quotes); an array of one string, four.
  const NON_OBJECTS: Array<[string, (bytes: number) => unknown]> = [
    ["a string", (bytes) => "x".repeat(bytes - 2)],
    ["an array of one string", (bytes) => ["x".repeat(bytes - 4)]],
  ];
  const SIZE_DETAIL = `context must be at most ${LIMIT} bytes as compact UTF-8 JSON.`;

  for (const [what, make] of NON_OBJECTS) {
    it(`${what} as the context, ${LIMIT + 1} bytes: the size 400, not "context must be an object.", with and without scope, and no Episteme call`, async () => {
      for (const entities of [undefined, [pairEntity("s1", SPE)]]) {
        const context = make(LIMIT + 1);
        assert.equal(Buffer.byteLength(JSON.stringify(context)), LIMIT + 1, "the context is one byte over as compact UTF-8 JSON");
        const api = spePair();
        const { reply } = await post(api, contextRequest(context, entities === undefined ? {} : { entities }));
        assert.equal(assertProblem(reply, 400).detail, SIZE_DETAIL);
        assert.ok(!reply.text.includes("xxxxxxxxxxxxxxxxxxxxxxxxx"), "the 400 body quotes nothing from the context");
        assert.deepEqual(api.calls, [], "no Episteme call");
      }
    });

    it(`${what} as the context, exactly ${LIMIT} bytes: past the size rule, so "context must be an object.", with and without scope, and no Episteme call`, async () => {
      for (const entities of [undefined, [pairEntity("s1", SPE)]]) {
        const context = make(LIMIT);
        assert.equal(Buffer.byteLength(JSON.stringify(context)), LIMIT, "the context is exactly at the limit as compact UTF-8 JSON");
        const api = spePair();
        const { reply } = await post(api, contextRequest(context, entities === undefined ? {} : { entities }));
        assert.equal(assertProblem(reply, 400).detail, "context must be an object.");
        assert.ok(!reply.text.includes("xxxxxxxxxxxxxxxxxxxxxxxxx"), "the 400 body quotes nothing from the context");
        assert.deepEqual(api.calls, [], "no Episteme call");
      }
    });
  }

  it("the size is the context's alone, not the body's: a large scope entity list and identity beside a small context are fine", async () => {
    const entities = Array.from({ length: 200 }, (_, i) => locationEntity(`e${i}`, "x".repeat(250)));
    const answer = await ask(spePair(), contextRequest(pairsContext(SPE), { entities }));
    assert.equal(answer.reply.status, 200);
    assert.equal(answer.body.entities?.length, 200);
    assert.ok(answer.api.calls.length > 0, "the context's pair was looked up beside the 200 refused scope entities");
  });
});
