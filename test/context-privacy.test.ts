// What the adapter keeps and says about a request's `context` (Intelligence Adapter Contract v1, section 11: the adapter
// "does not log the `context` and does not keep it beyond the call"; PRD AD-30, AD-33, AD-34 and The context path, "What
// is kept"; design section 5; issues 14 and 22). Markers (unlikely strings) go into every member of the `context`, into
// the message, `Error.name`, `code`, `detail`, `title` and stack of an error, and into what Episteme answers. A marker
// from a member the adapter does not read must appear in no log line, error or answer. The pair's name is a member name,
// which a check of string values never sees, so every path plants a marker as the name of its pair (it matches the
// pattern of a pair's name, so a request with it is valid) and looks for it in every log line, error and answer. A box
// name may appear only where the
// contract allows it: requested resource ids, entity members and the short grounding findings of an answer; never in a
// log line, a `400` detail or the body of an unexpected error. Both catch paths of the server log a fixed message whose
// values come from a fixed allowlist of local error categories and adapter codes; anything else is logged as `unknown`.
// The Episteme client's own error message is in episteme-client.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EpistemeClient } from "../src/episteme-client.ts";
import { upstream } from "../src/errors.ts";
import {
  assertProblem,
  okBody,
  pairEntity,
  postResolve,
  resolveRequest,
  ROUTE,
  startAdapter,
  waitFor,
} from "./contract-helpers.ts";
import {
  ASR,
  contextOnly,
  contextRequest,
  MISSING,
  NOW,
  pairsContext,
  type Posted,
  post,
  SPE,
  twoSites,
} from "./context-helpers.ts";
import { FakeApi, speSite } from "./helpers.ts";

/** Unlikely strings, kept so a test can look for every one it planted. */
function markerSet() {
  const all: string[] = [];
  return {
    all,
    mark(label: string): string {
      const value = `ZZ${label.replace(/[^A-Za-z0-9]/g, "").toUpperCase()}-${all.length + 1}-Q7X`;
      all.push(value);
      return value;
    },
  };
}

type Markers = ReturnType<typeof markerSet>;

/** The `boxPairs` value of one pair under a marker as its name: the shape of box-migration v2.0.1. */
const namedPair = (m: Markers, pair: readonly unknown[]): Record<string, unknown> => ({ [m.mark("pair")]: [...pair] });

/**
 * The whole context of a box-migration intent, every member holding markers, as keys and as values at several depths.
 * `boxPairs` is the value to put under `constraints.boxPairs`, built by the caller (undefined leaves it out).
 */
function markedContext(m: Markers, boxPairs: unknown): Record<string, unknown> {
  return {
    targets: { [m.mark("key-target")]: m.mark("target"), maxDowntimeMinutes: m.mark("downtime"), list: [m.mark("t1"), { deep: m.mark("t2") }] },
    constraints: {
      boxPairs,
      priority: m.mark("priority"),
      [m.mark("key-constraint")]: [m.mark("c1")],
      notes: { n: m.mark("c2"), more: [[m.mark("c3")]] },
    },
    preferences: { preferredMigrationStrategy: m.mark("strategy"), [m.mark("key-preference")]: { x: m.mark("p1") } },
    [m.mark("key-top")]: m.mark("top"),
    extra: [[m.mark("e1"), m.mark("e2")]],
  };
}

const everywhere = (posted: Posted): string => `${posted.reply.text}\n${JSON.stringify(posted.logs)}`;
const logText = (posted: Pick<Posted, "logs">): string => JSON.stringify(posted.logs);

function assertNone(where: string, haystack: string, needles: readonly string[]): void {
  for (const needle of needles) assert.ok(!haystack.includes(needle), `${needle} appears in ${where}`);
}

/** An error whose every readable part carries a marker, and that is no AdapterError. */
function hostileError(m: ReturnType<typeof markerSet>): Error {
  return Object.assign(new Error(`lookup failed ${m.mark("message")}`), {
    name: m.mark("name"),
    code: m.mark("code"),
    detail: m.mark("detail"),
    title: m.mark("title"),
    stack: `${m.mark("stack")}\n    at lookup (${m.mark("file")}:1:1)`,
  });
}

// ---------------------------------------------------------------------------------------------------------------

describe("no marker from a member of the context the adapter does not read appears in any log line, error or answer", () => {
  interface Path {
    what: string;
    /** The `boxPairs` value, built from the marker set so the pair's name is a marker; undefined leaves boxPairs out. */
    boxPairs: ((m: Markers) => unknown) | undefined;
    prepare?: (api: FakeApi, m: Markers) => void;
    status: number;
    /** The envelope status of a 200 answer. */
    answer?: string;
    /** The exact detail of a 400 (design section 2.1): it names the path and quotes no value and no name. */
    detail?: string;
  }
  const BOX_PAIRS_OBJECT = "context.constraints.boxPairs must be an object.";
  const ONE_PAIR = "context.constraints.boxPairs must hold exactly one pair.";
  const PAIR_NAME_FORM =
    "The name of the pair in context.constraints.boxPairs must be 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.";
  const PAIR_VALUE_FORM = "The pair in context.constraints.boxPairs must be an array of two strings.";
  const PATHS: Path[] = [
    { what: "an ok answer", boxPairs: (m) => namedPair(m, SPE), status: 200, answer: "ok" },
    {
      what: "two named pairs (400)",
      boxPairs: (m) => ({ [m.mark("pair")]: [...SPE], [m.mark("pair")]: [...ASR] }),
      status: 400,
      detail: ONE_PAIR,
    },
    { what: "a list of pairs, the earlier form (400)", boxPairs: () => [[...SPE]], status: 400, detail: BOX_PAIRS_OBJECT },
    // the marker starts with an underscore, so the name breaks the pattern of a pair's name
    {
      what: "a pair name that breaks the pattern (400)",
      boxPairs: (m) => ({ [`_${m.mark("pair")}`]: [...SPE] }),
      status: 400,
      detail: PAIR_NAME_FORM,
    },
    { what: "a pair Episteme does not hold", boxPairs: (m) => namedPair(m, [SPE[0], MISSING]), status: 200, answer: "not-found" },
    { what: "a pair with an invalid name", boxPairs: (m) => namedPair(m, ["bad name", SPE[1]]), status: 200, answer: "needs-enrichment" },
    {
      what: "an Episteme failure, answered unavailable",
      boxPairs: (m) => namedPair(m, SPE),
      prepare: (api) => api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme.")),
      status: 200,
      answer: "unavailable",
    },
    { what: "a context with no boxPairs (400)", boxPairs: undefined, status: 400, detail: BOX_PAIRS_OBJECT },
    { what: "a context with a pair of one name (400)", boxPairs: (m) => namedPair(m, [SPE[0]]), status: 400, detail: PAIR_VALUE_FORM },
    { what: "a context with a pair that is a string (400)", boxPairs: (m) => ({ [m.mark("pair")]: SPE[0] }), status: 400, detail: PAIR_VALUE_FORM },
    {
      what: "an unexpected error while the pair is built (500)",
      boxPairs: (m) => namedPair(m, SPE),
      prepare: (api, m) => api.failWith(hostileError(m)),
      status: 500,
    },
  ];

  for (const path of PATHS) {
    it(`${path.what}: every context member carries markers, and none is logged, answered or echoed`, async () => {
      const m = markerSet();
      const api = twoSites();
      path.prepare?.(api, m);
      const context = markedContext(m, path.boxPairs?.(m));
      const contextMarkers = [...m.all];
      const posted = await post(api, contextRequest(context));
      assert.equal(posted.reply.status, path.status, `HTTP status: ${posted.reply.text.slice(0, 200)}`);
      if (path.answer !== undefined) assert.equal(okBody(posted.reply).status, path.answer);
      if (path.status === 400) assert.equal(assertProblem(posted.reply, 400).detail, path.detail);
      assertNone("a log line, an error or an answer", everywhere(posted), m.all);
      assert.ok(contextMarkers.length > 10, "the context holds many markers");
    });
  }

  it("the same request answered again from the cache (HIT) and as a refusal leaves no marker in the logs of any of the three", async () => {
    const m = markerSet();
    const api = twoSites();
    const s = await startAdapter({ api, now: () => NOW });
    try {
      // each request names its pair under a new marker: the name is no part of the cache key, so the second is a HIT
      const request = (pair: readonly string[], options: { entities?: Array<ReturnType<typeof pairEntity>> } = {}) =>
        contextRequest(markedContext(m, namedPair(m, pair)), { mode: "cached-ok", ...options });
      assert.equal(okBody(await postResolve(s.base, request(SPE))).status, "ok");
      const warm = await postResolve(s.base, request(SPE));
      assert.equal(warm.headers["x-cache"], "HIT");
      // scope SPE with the context naming ASR: entity-limit, a refusal
      assert.equal(okBody(await postResolve(s.base, request(ASR, { entities: [pairEntity("s1", SPE)] }))).status, "needs-enrichment");
      assertNone("the logs", JSON.stringify(s.logs), m.all);
      assertNone("the answer", warm.text, m.all);
    } finally {
      await s.close();
    }
  });

  it("a marker in a member the adapter does not read is not part of what the cache keeps: another context for the pair is answered from the cache with no trace of the first", async () => {
    const m = markerSet();
    const api = speSite().api;
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = contextRequest(markedContext(m, namedPair(m, SPE)), { mode: "cached-ok", requestId: "req-private-1" });
      assert.equal(okBody(await postResolve(s.base, first)).status, "ok");
      const second = await postResolve(s.base, contextOnly([SPE], { mode: "cached-ok", requestId: "req-private-2" }));
      assert.equal(second.headers["x-cache"], "HIT");
      assertNone("the answer served from the cache", second.text, m.all);
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("the request log adds nothing from the context", () => {
  const POST = (logs: Array<Record<string, unknown>>) => logs.find((entry) => entry.method === "POST");

  it("a context request logs the same fields as a scope request for the pair, and no value of the context", async () => {
    const m = markerSet();
    const viaScope = await post(speSite().api, resolveRequest(SPE, { mode: "cached-ok" }));
    const viaContext = await post(speSite().api, contextRequest(markedContext(m, namedPair(m, SPE)), { mode: "cached-ok" }));
    assert.equal(okBody(viaContext.reply).status, "ok");
    const [scopeEntry, contextEntry] = [POST(viaScope.logs), POST(viaContext.logs)];
    assert.ok(scopeEntry && contextEntry, "each request is logged");
    assert.deepEqual(Object.keys(contextEntry).sort(), Object.keys(scopeEntry).sort(), "the context adds no field to the request log");
    assert.equal(contextEntry.path, ROUTE);
    assert.equal(contextEntry.status, 200);
    assert.equal(contextEntry.resolveStatus, "ok");
    assertNone("the request log", logText(viaContext), m.all);
  });

  it("a context request answered with entity-limit for its pair logs the same fields as any refusal, and nothing from the context", async () => {
    const m = markerSet();
    // scope SPE, and the context names ASR
    const posted = await post(twoSites(), contextRequest(markedContext(m, namedPair(m, ASR)), { entities: [pairEntity("s1", SPE)] }));
    assert.equal(okBody(posted.reply).status, "needs-enrichment");
    const entry = POST(posted.logs);
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry).sort(), ["cache", "correlationId", "intentId", "method", "ms", "path", "requestId", "resolveStatus", "status"]);
    assertNone("the request log", logText(posted), m.all);
  });

  it("a rejected context logs only the method, path, status and duration, and nothing from the context", async () => {
    const m = markerSet();
    const posted = await post(speSite().api, contextRequest(markedContext(m, undefined)));
    assert.match(String(assertProblem(posted.reply, 400).detail), /context/);
    const entry = POST(posted.logs);
    assert.ok(entry);
    assert.equal(entry.status, 400);
    assert.deepEqual(Object.keys(entry).filter((key) => !["method", "path", "status", "ms", "requestId", "correlationId", "intentId"].includes(key)), []);
    assertNone("the request log", logText(posted), m.all);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("a box name is never logged, quoted in a 400 detail or put in the body of an unexpected error", () => {
  const NAMES = [...SPE, ...ASR, MISSING];

  it("the answers may name the boxes; no log line does, whatever the outcome", async () => {
    const api = twoSites();
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const ok = okBody(await postResolve(s.base, contextOnly([SPE])));
      assert.equal(ok.status, "ok");
      assert.ok(JSON.stringify(ok).includes(SPE[0]), "an answer names the boxes it is about, as the contract allows");
      assert.equal(okBody(await postResolve(s.base, contextOnly([[SPE[0], MISSING]]))).status, "not-found");
      // scope SPE, and the context names ASR: entity-limit
      assert.equal(okBody(await postResolve(s.base, contextRequest(pairsContext(ASR), { entities: [pairEntity("s1", SPE)] }))).status, "needs-enrichment");
      assert.equal(okBody(await postResolve(s.base, contextOnly([[SPE[0], SPE[0]]]))).status, "needs-enrichment");
      assert.equal(okBody(await postResolve(s.base, contextRequest(pairsOf(ASR), { entities: [pairEntity("s1", ASR)] }))).status, "ok");
      assertNone("the logs", JSON.stringify(s.logs), NAMES);
    } finally {
      await s.close();
    }
  });

  it("a 400 for a pair that cannot be read quotes no name", async () => {
    for (const boxPairs of [
      { "pair-1": [SPE[0]] },
      { "pair-1": [SPE[0], 202] },
      { "pair-1": [SPE[0], SPE[1], ASR[0]] },
      { "pair-1": SPE[0] },
      { "pair-1": [...SPE], "pair-2": [...ASR] },
      [[...SPE]],
    ]) {
      const posted = await post(speSite().api, contextRequest({ constraints: { boxPairs } }));
      assert.match(String(assertProblem(posted.reply, 400).detail), /context/);
      assertNone("the 400 body or the logs", everywhere(posted), NAMES);
    }
  });

  it("an unexpected error whose message names the boxes: a 500 with the fixed body, and the names are not in the logs", async () => {
    const api = speSite().api;
    api.failWith(new Error(`lookup failed for ${SPE[0]} and ${SPE[1]}`));
    const posted = await post(api, contextOnly([SPE]));
    const problem = assertProblem(posted.reply, 500);
    assert.equal(problem.code, "INTERNAL");
    assert.equal(problem.detail, "Unexpected error.");
    assertNone("the 500 body or the logs", everywhere(posted), NAMES);
    assert.ok(posted.logs.some((entry) => entry.level === "error"), "the failure is still logged, with a fixed message");
  });

  it("the same for a scope request: the unexpected error's message is not logged either", async () => {
    const api = speSite().api;
    api.failWith(new Error(`lookup failed for ${SPE[0]} and ${SPE[1]}`));
    const posted = await post(api, resolveRequest(SPE));
    assertProblem(posted.reply, 500);
    assertNone("the 500 body or the logs", everywhere(posted), NAMES);
  });
});

/** The context of one named pair, for a request that also names the pair in scope. */
function pairsOf(pair: readonly string[]): Record<string, unknown> {
  return { constraints: { boxPairs: { "pair-1": [...pair] } } };
}

// ---------------------------------------------------------------------------------------------------------------

describe("both catch paths of the server log a fixed message, with values from a fixed allowlist, and anything else as unknown", () => {
  for (const [kind, request] of [
    ["a scope request", () => resolveRequest(SPE)],
    ["a context request", () => contextOnly([SPE])],
  ] as const) {
    catchPaths(kind, request);
  }
});

function catchPaths(kind: string, request: () => unknown): void {
  const errorEntries = (posted: Pick<Posted, "logs">) => posted.logs.filter((entry) => entry.level === "error" || entry.level === "warn");

  it(`${kind}: an error with markers in its message, name, code, detail, title and stack: none is logged, the failure is, and the value is unknown`, async () => {
    const m = markerSet();
    const api = speSite().api;
    api.failWith(hostileError(m));
    const posted = await post(api, request());
    assert.equal(posted.reply.status, 500);
    assertNone("a log line or the answer", everywhere(posted), m.all);
    const [entry] = errorEntries(posted);
    assert.ok(entry, "the failure is logged");
    assert.match(JSON.stringify(entry), /unknown/, "a value outside the allowlist is logged as unknown");
  });

  it(`${kind}: a thrown string and a thrown object are logged as unknown, not as their text`, async () => {
    for (const thrown of ["a thrown text ZZTHROWN-1-Q7X", { code: "ZZTHROWN-2-Q7X", message: "ZZTHROWN-3-Q7X" }]) {
      const api = speSite().api;
      api.failWith(thrown as unknown as Error);
      const posted = await post(api, request());
      assert.equal(posted.reply.status, 500);
      assertNone("a log line or the answer", everywhere(posted), ["ZZTHROWN-1-Q7X", "ZZTHROWN-2-Q7X", "ZZTHROWN-3-Q7X", "a thrown text"]);
      assert.match(JSON.stringify(errorEntries(posted)), /unknown/);
    }
  });

  it(`${kind}: the message is fixed: two unrelated errors are logged with the same message text`, async () => {
    const m = markerSet();
    const messages: unknown[] = [];
    for (const error of [hostileError(m), new RangeError("another failure entirely"), new TypeError("and a third")]) {
      const api = speSite().api;
      api.failWith(error);
      const posted = await post(api, request());
      assert.equal(posted.reply.status, 500);
      messages.push(errorEntries(posted)[0]?.msg);
    }
    assert.ok(typeof messages[0] === "string" && messages[0].length > 0, "the failure is logged with a message");
    assert.deepEqual(new Set(messages).size, 1, `one fixed message, not the error's own: ${JSON.stringify(messages)}`);
  });

  it(`${kind}: an adapter error whose code is not an adapter code is answered unavailable and logged as unknown, with no marker`, async () => {
    const m = markerSet();
    const api = speSite().api;
    api.failWith(upstream(m.mark("adapter-code"), `Episteme said ${m.mark("adapter-message")}`));
    const posted = await post(api, request());
    assert.equal(okBody(posted.reply).status, "unavailable");
    assertNone("a log line or the answer", everywhere(posted), m.all);
    assert.match(logText(posted), /unknown/);
  });

  it(`${kind}: the adapter's own codes are kept: an unreachable Episteme is logged with its code, so the failure can still be told`, async () => {
    for (const code of ["UPSTREAM_UNREACHABLE", "UPSTREAM_TIMEOUT", "UPSTREAM_ERROR", "GRAPH_UNCONFIRMED"]) {
      const api = speSite().api;
      api.failWith(upstream(code, "A fixed message of the adapter.", code === "UPSTREAM_TIMEOUT" ? 504 : 502));
      const posted = await post(api, request());
      assert.equal(okBody(posted.reply).status, "unavailable", code);
      assert.ok(logText(posted).includes(code), `${code} is logged`);
    }
  });

  it(`${kind}: a failure while the answer is written is logged with a fixed message too, not with the error's own text`, async () => {
    const m = markerSet();
    // an adapter error with an impossible HTTP status passes the resolver and fails in writeHead, the second catch path
    const api = speSite().api;
    api.failWith(upstream(m.mark("code"), `Episteme said ${m.mark("message")}`, 42));
    const s = await startAdapter({ api, now: () => NOW });
    try {
      await postResolve(s.base, request()).catch(() => undefined);
      assert.ok(await waitFor(() => s.logs.some((entry) => entry.method === "POST"), 2_000), "the request is logged");
      const text = JSON.stringify(s.logs);
      assertNone("a log line", text, m.all);
      assert.ok(!text.includes("Invalid status code"), `the raw message of the error is not logged: ${text.slice(0, 300)}`);
      assert.ok(s.logs.some((entry) => entry.level === "error"), "the failure is logged");
      assert.match(text, /unknown|RangeError/, "with a value from the allowlist, or unknown");
    } finally {
      await s.close();
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------

describe("what Episteme answers with is not logged or sent on: its code, detail and title never reach a log line or an answer", () => {
  const STATUSES = [400, 401, 403, 404, 429, 500, 502, 503];
  const client = (m: ReturnType<typeof markerSet>, status: number) =>
    new EpistemeClient({
      baseUrl: "https://episteme.example/api/v1/knowledge",
      ontologyId: "1000053",
      apiKey: "kpi_privacy_test_key",
      minIntervalMs: 0,
      maxRetries: 1,
      sleep: async () => {},
      fetchImpl: (async () =>
        new Response(JSON.stringify({ code: m.mark("ep-code"), detail: m.mark("ep-detail"), title: m.mark("ep-title") }), {
          status,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

  for (const status of STATUSES) {
    it(`HTTP ${status} with a code, detail and title: the answer is unavailable, and none of the three is in a log line or the answer`, async () => {
      const m = markerSet();
      const posted = await post(client(m, status), contextOnly([SPE]));
      assert.equal(okBody(posted.reply).status, "unavailable");
      assertNone("a log line or the answer", everywhere(posted), m.all);
    });
  }

  it("a reply that is not JSON, naming a marker, is not logged either", async () => {
    const m = markerSet();
    const marker = m.mark("html");
    const api = new EpistemeClient({
      baseUrl: "https://episteme.example/api/v1/knowledge",
      ontologyId: "1000053",
      apiKey: "kpi_privacy_test_key",
      minIntervalMs: 0,
      fetchImpl: (async () => new Response(`<html>${marker}</html>`, { status: 200 })) as typeof fetch,
    });
    const posted = await post(api, contextOnly([SPE]));
    assert.equal(okBody(posted.reply).status, "unavailable");
    assertNone("a log line or the answer", everywhere(posted), [marker]);
  });

  it("a failing fetch whose error has markers in its message, name and code is not logged", async () => {
    const m = markerSet();
    const api = new EpistemeClient({
      baseUrl: "https://episteme.example/api/v1/knowledge",
      ontologyId: "1000053",
      apiKey: "kpi_privacy_test_key",
      minIntervalMs: 0,
      fetchImpl: (async () => {
        throw hostileError(m);
      }) as typeof fetch,
    });
    const posted = await post(api, contextOnly([SPE]));
    assert.equal(okBody(posted.reply).status, "unavailable");
    assertNone("a log line or the answer", everywhere(posted), m.all);
  });
});
