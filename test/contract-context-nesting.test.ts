// Regression tests for three ways a reader of the intent's `context` can go wrong (Intelligence Adapter Contract v1,
// sections 4 and 5; PRD AD-43; issues 14 and 22). The ordinary cases of the context path are in contract-context.test.ts.
//
// Depth. JSON.stringify recurses, and on Node 24 it throws a RangeError at about 6,200 levels of nested arrays (a little
// over 6,000 of objects). A context nested that deep is only about 12 KB, so a reader that measured the context with
// JSON.stringify would answer 500 for a request the contract says to read, and one that is deeper still is over the
// limit and must be a 400. JSON.parse, which the server runs first, has no depth limit that matters here, so the 400 of
// a context nested 40,000 or 500,000 levels deep is the request reader's own size rule (INVALID_REQUEST), not the
// parser's (BAD_JSON) and not the body cap's (413, over 1 MiB). The nested text is built by repetition: nothing here
// recurses or stringifies a deep value. Node 26's JSON.stringify does not throw at these depths, so on Node 26 these
// tests pass for a naive reader too; they prove the point on the Node the service runs on (24).
//
// Own members. The reader takes `constraints` and `boxPairs` only from the members an object holds itself, and the one
// pair's name from the own members of `boxPairs` (`Object.keys`). A body that names a member `__proto__` makes JSON.parse
// create an own data member of that name, which is never the prototype, and the reader must not take `constraints` or
// `boxPairs` from it, nor be moved by an ignored one; as the name of the one pair it breaks the pattern of a pair's name,
// and beside another member it makes two pairs. A member `boxPairs` would only inherit is not a pair either.
//
// Size. The limit counts the compact UTF-8 JSON of what was parsed, not the received text. The boundary tests of
// contract-context.test.ts pad one member with ASCII, two-, three- and four-byte characters, and spell the body with
// whitespace and with \uXXXX escapes; the table at the end adds the other spellings (escapes that stay escapes, lone
// surrogates, numbers, member names, structure, repeated names) and checks each against the byte count of
// JSON.stringify of the parsed context.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, echoOf, okBody, pairEntity, type ResolveResponseBody, resolveRequest, ROUTE, send, startAdapter } from "./contract-helpers.ts";
import {
  ASR,
  type Asked,
  ask,
  assertAnswer,
  type ContextRequestBody,
  contextOfBytes,
  contextRequest,
  NOW,
  type Posted,
  SPE,
  twoSites,
  withoutScope,
  xCacheOf,
} from "./context-helpers.ts";
import { type FakeApi, speSite } from "./helpers.ts";

/** The most bytes a `context` may hold as compact UTF-8 JSON. */
const LIMIT = 65_536;
/** The most bytes the body reader lets through (src/server.ts), as sent. */
const BODY_LIMIT = 1_048_576;
/** A text that no `400` detail may quote. */
const VALUE = "ZZ-private-value-0002";

/** The pairs as JSON text. */
const PAIR = JSON.stringify(SPE);
const OTHER_PAIR = JSON.stringify(ASR);
/** The one named pair, as a `boxPairs` value (the second pair's name is for the pair that must be ignored). */
const NAMED = `{"pair-1":${PAIR}}`;
const OTHER_NAMED = `{"pair-2":${OTHER_PAIR}}`;
/** The member every readable context here has: one named pair of two fictional boxes. */
const CONSTRAINTS = `"constraints":{"boxPairs":${NAMED}}`;
/** The exact 400 details of design section 2.1 that this file reaches. */
const ONE_PAIR = /^context\.constraints\.boxPairs must hold exactly one pair\.$/;
const NAME_FORM = /^The name of the pair in context\.constraints\.boxPairs must be 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit\.$/;

/** The two requests every case runs as: the context alone, and a valid scope entity beside it. The `context` is replaced by raw text. */
const VARIANTS: Array<[string, ContextRequestBody]> = [
  ["no scope", contextRequest(null)],
  ["a valid scope entity beside it", contextRequest(null, { entities: [pairEntity("s1", SPE)] })],
];

// ---------------------------------------------------------------------------------------------------------------
// Raw bodies: a deep or `__proto__`-named value cannot be built by an object literal or sent through JSON.stringify
// ---------------------------------------------------------------------------------------------------------------

/** `levels` arrays around `bottom`, built by repetition. */
const nestedArrays = (levels: number, bottom: string): string => "[".repeat(levels) + bottom + "]".repeat(levels);
/** `levels` objects around `bottom`, each with one member named `e`, built by repetition. */
const nestedObjects = (levels: number, bottom: string): string => '{"e":'.repeat(levels) + bottom + "}".repeat(levels);
type Nest = (levels: number, bottom: string) => string;

/** The text of the request with this raw text as its `context`. */
function bodyText(request: ContextRequestBody, contextText: string): string {
  const { context: _context, ...rest } = request;
  return `${JSON.stringify(rest).slice(0, -1)},"context":${contextText}}`;
}

/** One raw body to a fresh adapter over `api`. */
async function postText(api: FakeApi, text: string): Promise<Posted> {
  const s = await startAdapter({ api, now: () => NOW });
  try {
    const reply = await send(s.base, ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: text });
    return { reply, logs: s.logs };
  } finally {
    await s.close();
  }
}

/** One raw body, whose answer must be HTTP 200 with a JSON body. */
async function askText(api: FakeApi, request: ContextRequestBody, contextText: string): Promise<Asked> {
  const posted = await postText(api, bodyText(request, contextText));
  return { ...posted, api, request, body: okBody(posted.reply) };
}

const errorsOf = (posted: Posted): Array<Record<string, unknown>> => posted.logs.filter((entry) => entry.level === "error");

// ---------------------------------------------------------------------------------------------------------------
// What a readable context is answered as, and what a refused one is
// ---------------------------------------------------------------------------------------------------------------

/** The answer a scope request for the pair gets from a fresh fake: what a context that names the pair must be answered as. */
const scopeAnswer = (api: FakeApi = speSite().api): Promise<Asked> => ask(api, resolveRequest(SPE));

const expectedBody = (alone: Asked, request: ContextRequestBody): ResolveResponseBody =>
  request.scope === undefined ? withoutScope(alone.body, request) : { ...alone.body, ...echoOf(request) };

/** The answer is the one a scope request for the pair gets, with the same Episteme calls, and nothing was logged as an error. */
function assertReadLikeScope(answer: Asked, alone: Asked): void {
  assertAnswer(answer);
  assert.equal(answer.body.status, alone.body.status);
  assert.deepEqual(answer.body, expectedBody(alone, answer.request));
  assert.deepEqual(answer.api.calls, alone.api.calls, "the same Episteme calls as a scope request");
  assert.equal(xCacheOf(answer), xCacheOf(alone));
  assert.deepEqual(errorsOf(answer), [], "nothing was logged as an unexpected error");
}

/**
 * A `400` of the request reader (INVALID_REQUEST: not the JSON parser's BAD_JSON and not the body cap's 413), whose
 * detail names the path, quotes none of `quoted`, and with no Episteme call.
 */
function assertContextRefused(posted: Posted, api: FakeApi, path: RegExp, quoted: readonly string[] = []): void {
  const problem = assertProblem(posted.reply, 400);
  assert.equal(problem.code, "INVALID_REQUEST", `refused by the request reader: ${JSON.stringify(problem)}`);
  assert.match(String(problem.detail), path, `the detail names the path: ${JSON.stringify(problem)}`);
  for (const text of quoted) assert.ok(!posted.reply.text.includes(text), `the 400 body quotes ${text}`);
  assert.deepEqual(api.calls, [], "a refused request must not reach Episteme");
  assert.deepEqual(errorsOf(posted), [], "nothing was logged as an unexpected error");
}

/** Nothing the requests set or read reached Object.prototype. */
function assertPrototypeClean(): void {
  const probe: Record<string, unknown> = {};
  assert.equal(Object.getPrototypeOf(probe), Object.prototype);
  for (const key of ["constraints", "boxPairs", "extra", "pair-1"]) assert.equal(key in probe, false, `${key} reached Object.prototype`);
}

// ---------------------------------------------------------------------------------------------------------------
// Depth
// ---------------------------------------------------------------------------------------------------------------

describe("a deeply nested context that is small in bytes is read, never answered 500", () => {
  const SHAPES: Array<[string, Nest, number]> = [
    ["arrays", nestedArrays, 6_500],
    ["arrays", nestedArrays, 30_000],
    ["objects", nestedObjects, 6_500],
    ["objects", nestedObjects, 10_000],
  ];
  const PLACES: Array<[string, (nested: string) => string]> = [
    ["context.extra", (nested) => `{${CONSTRAINTS},"extra":${nested}}`],
    ["context.constraints.extra", (nested) => `{"constraints":{"boxPairs":${NAMED},"extra":${nested}}}`],
  ];

  for (const [variant, request] of VARIANTS) {
    for (const [shape, nest, levels] of SHAPES) {
      for (const [place, within] of PLACES) {
        it(`${shape} ${levels} levels deep in ${place} (${variant}): the one-pair answer`, async () => {
          const contextText = within(nest(levels, '"bottom"'));
          assert.ok(Buffer.byteLength(contextText) < LIMIT, "the context is under the limit, so it must be read");
          const alone = await scopeAnswer();
          assert.equal(alone.body.status, "ok");
          assertReadLikeScope(await askText(speSite().api, request, contextText), alone);
        });
      }
    }
  }
});

describe("a context nested too deep to be small is a 400 of the size rule, never a 500", () => {
  // JSON.parse accepts every one of these: the body is under 1 MiB, so the refusal is the request reader's size rule.
  const TOO_DEEP: Array<[string, Nest, number]> = [
    ["arrays", nestedArrays, 40_000],
    ["objects", nestedObjects, 40_000],
    ["arrays", nestedArrays, 500_000],
  ];

  for (const [variant, request] of VARIANTS) {
    for (const [shape, nest, levels] of TOO_DEEP) {
      it(`${shape} ${levels} levels deep (${variant}): 400 INVALID_REQUEST naming context, quoting no value, no Episteme call`, async () => {
        const contextText = `{${CONSTRAINTS},"extra":${nest(levels, JSON.stringify(VALUE))}}`;
        const text = bodyText(request, contextText);
        assert.ok(Buffer.byteLength(contextText) > LIMIT, "the context is over the limit");
        assert.ok(Buffer.byteLength(text) < BODY_LIMIT, "and the body is under the body cap, so the size rule is what refuses it");
        const api = speSite().api;
        assertContextRefused(await postText(api, text), api, /context.*bytes/, [VALUE, "[[[", '{"e"']);
      });
    }
  }

  /**
   * A context of exactly `bytes` as compact UTF-8 JSON, whose `extra` member nests `nest` as deep as that allows, around a
   * short ASCII string chosen so the count lands exactly (a level is `unit` bytes).
   */
  function deepContextOfBytes(bytes: number, nest: Nest, unit: number): { text: string; levels: number } {
    const room = bytes - Buffer.byteLength(`{${CONSTRAINTS},"extra":}`);
    let filler = 0;
    while ((room - (filler + 2)) % unit !== 0) filler++;
    const levels = (room - (filler + 2)) / unit;
    const text = `{${CONSTRAINTS},"extra":${nest(levels, `"${"x".repeat(filler)}"`)}}`;
    assert.equal(Buffer.byteLength(text), bytes, "the context is exactly the target size (it has no whitespace to count)");
    return { text, levels };
  }

  for (const [variant, request] of VARIANTS) {
    for (const [shape, nest, unit] of [
      ["arrays", nestedArrays, 2],
      ["objects", nestedObjects, 6],
    ] as const) {
      it(`${shape} nested as deep as ${LIMIT} bytes allow (${variant}): read`, async () => {
        const { text, levels } = deepContextOfBytes(LIMIT, nest, unit);
        assert.ok(levels > 6_500, `${levels} levels is deeper than JSON.stringify manages on Node 24`);
        assertReadLikeScope(await askText(speSite().api, request, text), await scopeAnswer());
      });

      it(`${shape} nested as deep as ${LIMIT + 1} bytes allow (${variant}): 400, one byte over`, async () => {
        const { text } = deepContextOfBytes(LIMIT + 1, nest, unit);
        const api = speSite().api;
        assertContextRefused(await postText(api, bodyText(request, text)), api, /context.*bytes/);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Own members: `__proto__`
// ---------------------------------------------------------------------------------------------------------------

describe("a member named __proto__ is an ordinary ignored member: never read as constraints or boxPairs, never merged in", () => {
  const UNREAD: Array<[string, string, RegExp]> = [
    ["context.__proto__ holds constraints with boxPairs", `{"__proto__":{"constraints":{"boxPairs":${NAMED}}}}`, /context\.constraints/],
    [
      "context.__proto__ holds constraints with boxPairs, and the context's own constraints has none",
      `{"__proto__":{"constraints":{"boxPairs":${NAMED}}},"constraints":{"priority":"high"}}`,
      /context\.constraints\.boxPairs/,
    ],
    ["context.constraints.__proto__ holds boxPairs", `{"constraints":{"__proto__":{"boxPairs":${NAMED}}}}`, /context\.constraints\.boxPairs/],
    [
      "__proto__ holds the pair in both the context and its constraints",
      `{"__proto__":{"constraints":{"boxPairs":${NAMED}}},"constraints":{"__proto__":{"boxPairs":${NAMED}}}}`,
      /context\.constraints\.boxPairs/,
    ],
    [
      "a __proto__ that holds a __proto__ that holds the pair",
      `{"__proto__":{"__proto__":{"constraints":{"boxPairs":${NAMED}}}}}`,
      /context\.constraints/,
    ],
    [
      "boxPairs is read from the constraints' own member even when __proto__ holds a good one: the own one is a bad shape",
      `{"constraints":{"boxPairs":"${VALUE}","__proto__":{"boxPairs":${NAMED}}}}`,
      /context\.constraints\.boxPairs/,
    ],
  ];

  for (const [variant, request] of VARIANTS) {
    for (const [what, contextText, path] of UNREAD) {
      it(`${what} (${variant}): not read, so 400 naming the path, quoting no value, with no Episteme call`, async () => {
        const api = speSite().api;
        assertContextRefused(await postText(api, bodyText(request, contextText)), api, path, [VALUE, ...SPE]);
        assertPrototypeClean();
      });
    }
  }

  // each carries the valid named pair SPE in its own constraints.boxPairs and, beside it, an ignored own __proto__ member
  const IGNORED: Array<[string, string]> = [
    ["a context-level __proto__ that names the other pair as constraints", `{"__proto__":{"constraints":{"boxPairs":${OTHER_NAMED}}},${CONSTRAINTS}}`],
    ["the same, after constraints", `{${CONSTRAINTS},"__proto__":{"constraints":{"boxPairs":${OTHER_NAMED}}}}`],
    ["a constraints-level __proto__ that names the other pair as boxPairs", `{"constraints":{"__proto__":{"boxPairs":${OTHER_NAMED}},"boxPairs":${NAMED}}}`],
    ["the same, after boxPairs", `{"constraints":{"boxPairs":${NAMED},"__proto__":{"boxPairs":${OTHER_NAMED}}}}`],
    ["__proto__ in both places, each naming the other pair", `{"__proto__":{"constraints":{"boxPairs":${OTHER_NAMED}}},"constraints":{"__proto__":{"boxPairs":${OTHER_NAMED}},"boxPairs":${NAMED}}}`],
    ["a context-level __proto__ that is null", `{"__proto__":null,${CONSTRAINTS}}`],
    ["a context-level __proto__ that is a string", `{"__proto__":"${VALUE}",${CONSTRAINTS}}`],
    ["a context-level __proto__ that is a number", `{"__proto__":7,${CONSTRAINTS}}`],
    ["a context-level __proto__ that is a list of pairs", `{"__proto__":[${OTHER_PAIR}],${CONSTRAINTS}}`],
    ["a context-level __proto__ that is empty", `{"__proto__":{},${CONSTRAINTS}}`],
    ["a __proto__ that holds a constructor and a prototype", `{"__proto__":{"constructor":{"prototype":{"constraints":{"boxPairs":${OTHER_NAMED}}}}},${CONSTRAINTS}}`],
    ["a constraints-level __proto__ that is a string", `{"constraints":{"__proto__":"${VALUE}","boxPairs":${NAMED}}}`],
  ];

  for (const [variant, request] of VARIANTS) {
    for (const [what, contextText] of IGNORED) {
      it(`${what} (${variant}): ignored, and the answer is the one-pair answer with no call for the other pair`, async () => {
        const answer = await askText(twoSites(), request, contextText);
        assertReadLikeScope(answer, await scopeAnswer(twoSites()));
        assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "the other pair is never asked of Episteme");
        assertPrototypeClean();
      });
    }
  }

  // padding of one ASCII member named __proto__, sized so the context is exactly `bytes` as compact UTF-8 JSON
  const protoPadded = (bytes: number): string => {
    const { context } = contextOfBytes(bytes - 2, "ascii"); // "__proto__" is two characters longer than "padding"
    const text = JSON.stringify(context).replace('"padding":', () => '"__proto__":');
    assert.equal(Buffer.byteLength(text), bytes, "the context is exactly the target size");
    return text;
  };

  for (const [variant, request] of VARIANTS) {
    it(`an ignored __proto__ member counts in the size like any other member: ${LIMIT} bytes is read (${variant})`, async () => {
      assertReadLikeScope(await askText(speSite().api, request, protoPadded(LIMIT)), await scopeAnswer());
    });

    it(`an ignored __proto__ member counts in the size like any other member: ${LIMIT + 1} bytes is a 400 (${variant})`, async () => {
      const api = speSite().api;
      assertContextRefused(await postText(api, bodyText(request, protoPadded(LIMIT + 1))), api, /context.*bytes/, ["xxxxxxxxxxxxxxxxxxxxxxxxx"]);
    });
  }

  // __proto__ as a pair's name: an own member of boxPairs like any other, so it is a name that breaks the pattern, or one of two members
  const PROTO_PAIRS: Array<[string, string, RegExp]> = [
    ["boxPairs whose one member is named __proto__", `{"constraints":{"boxPairs":{"__proto__":${PAIR}}}}`, NAME_FORM],
    ["boxPairs with a member named __proto__ beside pair-1", `{"constraints":{"boxPairs":{"__proto__":${PAIR},"pair-1":${PAIR}}}}`, ONE_PAIR],
  ];

  for (const [variant, request] of VARIANTS) {
    for (const [what, contextText, detail] of PROTO_PAIRS) {
      it(`${what} (${variant}): 400 with the exact detail, the pair's value never read, nothing moved onto Object.prototype`, async () => {
        const api = speSite().api;
        assertContextRefused(await postText(api, bodyText(request, contextText)), api, detail, [VALUE, "__proto__", ...SPE]);
        assertPrototypeClean();
      });
    }
  }

  it("a pair-1 that Object.prototype holds is not a pair of an empty own boxPairs: 400, the one-pair detail", async () => {
    Object.defineProperty(Object.prototype, "pair-1", { value: [...SPE], configurable: true, writable: true, enumerable: false });
    try {
      for (const [, request] of VARIANTS) {
        const api = speSite().api;
        assertContextRefused(await postText(api, bodyText(request, '{"constraints":{"boxPairs":{}}}')), api, ONE_PAIR, SPE);
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "pair-1");
    }
    assertPrototypeClean();
  });

  // An ENUMERABLE pair-1 on Object.prototype: a reader that listed names with for...in would see it as a member of boxPairs.
  const inheritEnumerablePair = (value: unknown) =>
    Object.defineProperty(Object.prototype, "pair-1", { value, configurable: true, writable: true, enumerable: true });

  it("an enumerable pair-1 that Object.prototype holds is not a pair of an empty own boxPairs: 400, the one-pair detail", async () => {
    inheritEnumerablePair([...SPE]);
    try {
      for (const [, request] of VARIANTS) {
        const api = speSite().api;
        assertContextRefused(await postText(api, bodyText(request, '{"constraints":{"boxPairs":{}}}')), api, ONE_PAIR, SPE);
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "pair-1");
    }
    assertPrototypeClean();
  });

  it("an enumerable pair-1 that Object.prototype holds is not counted beside an own pair: only the own pair is read, and the answer is the one-pair answer", async () => {
    // the own pair is SPE under pair-2; the inherited pair-1 names ASR, which must never be asked of Episteme
    const alone = await scopeAnswer(twoSites());
    inheritEnumerablePair([...ASR]);
    try {
      for (const [, request] of VARIANTS) {
        const answer = await askText(twoSites(), request, `{"constraints":{"boxPairs":{"pair-2":${PAIR}}}}`);
        assertReadLikeScope(answer, alone);
        assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "the inherited pair is never asked of Episteme");
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "pair-1");
    }
    assertPrototypeClean();
  });

  it("a member the context or constraints would only inherit is not read either (checked with constraints and boxPairs defined on Object.prototype)", async () => {
    const hide = (name: string, value: unknown) => Object.defineProperty(Object.prototype, name, { value, configurable: true, writable: true, enumerable: false });
    hide("constraints", { boxPairs: { "pair-1": [...SPE] } });
    hide("boxPairs", { "pair-1": [...SPE] });
    try {
      for (const [contextText, path] of [
        ["{}", /context\.constraints/],
        ['{"constraints":{}}', /context\.constraints\.boxPairs/],
        ['{"extra":1}', /context\.constraints/],
      ] as const) {
        for (const [, request] of VARIANTS) {
          const api = speSite().api;
          assertContextRefused(await postText(api, bodyText(request, contextText)), api, path, SPE);
        }
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "constraints");
      Reflect.deleteProperty(Object.prototype, "boxPairs");
    }
    assertPrototypeClean();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Size: the byte count of JSON.stringify of the parsed context, whatever the body spells
// ---------------------------------------------------------------------------------------------------------------

describe("the context's size is the compact UTF-8 JSON of what was parsed: a read context is one JSON.stringify counts at most 65,536 bytes", () => {
  interface Spelling {
    what: string;
    /** The members are the values of an array, or `"name":value` members of an object. */
    container: "array" | "object";
    count: number;
    /** The received text of member `i`. */
    member: (i: number) => string;
  }

  const SPELLINGS: Spelling[] = [
    { what: "strings of a quote and a backslash, which compact JSON keeps as two-byte escapes", container: "array", count: 8_000, member: () => '"\\"\\\\"' },
    { what: "strings of control characters, which compact JSON keeps as escapes of 2 and 6 bytes", container: "array", count: 2_500, member: () => '"\\u0001\\n\\t\\u001f"' },
    { what: "lone surrogates, which compact JSON keeps as 6-byte escapes", container: "array", count: 6_000, member: (i) => (i % 2 === 0 ? '"\\ud800"' : '"\\udc00"') },
    { what: "surrogate pairs spelled as escapes, which compact JSON writes as one 4-byte character", container: "array", count: 4_000, member: () => '"\\ud83d\\ude00"' },
    { what: "U+2028 and U+2029 written as themselves, which compact JSON leaves unescaped at 3 bytes each", container: "array", count: 5_000, member: () => '"  "' },
    { what: "U+2028 and U+2029 spelled as escapes, which compact JSON writes as the characters", container: "array", count: 6_000, member: () => '"\\u2028\\u2029"' },
    { what: "member names with a quote, a line break and multi-byte characters", container: "object", count: 3_000, member: (i) => `"k${i}\\"é€\\n":null` },
    { what: "member names spelled as escapes of ASCII letters", container: "object", count: 4_000, member: (i) => `"\\u006b${i}":1` },
    { what: "member names and values of four-byte characters", container: "object", count: 3_000, member: (i) => `"😀${i}":"😀"` },
    { what: "numbers spelled longer than compact JSON writes them", container: "array", count: 3_000, member: () => "1.00000000000000" },
    { what: "numbers that compact JSON writes longer than they are spelled (1E21 is 1e+21)", container: "array", count: 8_000, member: () => "1E21" },
    { what: "negative zero, which compact JSON writes as 0", container: "array", count: 8_000, member: () => "-0" },
    { what: "empty arrays and objects: only brackets, braces and commas", container: "array", count: 12_000, member: (i) => (i % 2 === 0 ? "[]" : "{}") },
    { what: "many short members: a comma and a colon for each", container: "object", count: 4_000, member: (i) => `"${i}":${i}` },
    { what: "one member name repeated, which parses to one member", container: "object", count: 6_000, member: () => '"same":"value"' },
  ];

  const compactBytes = (text: string): number => Buffer.byteLength(JSON.stringify(JSON.parse(text)));

  /** A context that holds the pair, `row`'s members in `extra`, and ASCII padding so that JSON.stringify of it is exactly `bytes` long. */
  function spelledContext(row: Spelling, bytes: number): string {
    const members = Array.from({ length: row.count }, (_, i) => row.member(i)).join(",");
    const bare = `{${CONSTRAINTS},"extra":${row.container === "array" ? `[${members}]` : `{${members}}`},"pad":""}`;
    const room = bytes - compactBytes(bare);
    assert.ok(room >= 0, `${row.what}: the members are already over ${bytes} bytes; use fewer`);
    const text = `${bare.slice(0, -2)}${"x".repeat(room)}"}`;
    assert.equal(compactBytes(text), bytes, "the context is exactly the target size as JSON.stringify counts it");
    return text;
  }

  for (const row of SPELLINGS) {
    for (const bytes of [LIMIT - 1, LIMIT, LIMIT + 1]) {
      const read = bytes <= LIMIT;
      it(`${row.what}: ${bytes} bytes counted by JSON.stringify is ${read ? "read" : "a 400"}, however many bytes were received`, async () => {
        const contextText = spelledContext(row, bytes);
        const counted = compactBytes(contextText);
        assert.equal(read, counted <= LIMIT, "the expected outcome is the byte count of JSON.stringify of the parsed context");
        const [, request] = VARIANTS[0] ?? assert.fail("no request");
        if (read) {
          const answer = await askText(speSite().api, request, contextText);
          assert.equal(answer.body.status, "ok", `${bytes} bytes counted, ${Buffer.byteLength(contextText)} received; issues: ${JSON.stringify(answer.body.issues)}`);
          assert.ok(answer.api.calls.length > 0, "the pair was looked up");
        } else {
          const api = speSite().api;
          assertContextRefused(await postText(api, bodyText(request, contextText)), api, /context.*bytes/, ["xxxxxxxxxxxxxxxxxxxxxxxxx"]);
        }
      });
    }
  }
});
