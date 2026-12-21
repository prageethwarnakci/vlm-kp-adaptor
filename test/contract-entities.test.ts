// What POST /intelligence/v1/knowledge answers for a request whose scope holds several entities, or an entity that
// this adapter does not ground (Intelligence Adapter Contract v1, sections 4 and 5; issue 11). A valid request is never
// answered 400: every schema-valid entity gets its own result in entities[], in request order, and none stops the
// others. An entity that is not admitted is answered needs-enrichment with a domain issue code and never reaches
// Episteme; the first admissible device-pair is grounded as a one-pair request is today; one pair per request is the
// limit for now. The envelope status is the most severe outcome; knowledge, kpVersion and completeness appear only on
// ok and partial, so a needs-enrichment, not-found or unavailable answer drops the pair's own degrading issues and has
// no X-Cache header. When an entity fails for several reasons the first of unsupported-entity, invalid-box-id,
// duplicate-ref and entity-limit wins, and only its issue is written. What stays 400 is in server.test.ts; the one-pair answers that must not change are in
// one-pair-characterisation.test.ts. Every test runs the real server over the in-memory Episteme of helpers.ts, and
// every answer is checked against the response schema's rules for the parts this change touches (the platform harness
// checks the same answers in contract-conformance.test.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { upstream } from "../src/errors.ts";
import {
  echoOf,
  locationEntity,
  okBody,
  pairEntity,
  postResolve,
  type Reply,
  type RequestOptions,
  type ResolveRequestBody,
  type ResolveResponseBody,
  resolveRequestFor,
  startAdapter,
} from "./contract-helpers.ts";
import { FakeApi, longIdSite, lpeSite, speSite, unplacedSite } from "./helpers.ts";

const NOW = new Date("2026-12-10T00:00:00.000Z");
const SPE = ["S3NR-SPE-201", "S3NR-SPE-202"] as const;
const ASR = ["S1SO-E-701", "S1SO-E-702"] as const;

type Entity = Record<string, unknown>;
type EntityResult = NonNullable<ResolveResponseBody["entities"]>[number];

interface Answer {
  api: FakeApi;
  request: ResolveRequestBody;
  reply: Reply;
  body: ResolveResponseBody;
}

/** One request holding these entities, to a fresh adapter over `api`; the answer must be HTTP 200. */
async function ask(
  api: FakeApi,
  entities: Entity[],
  options: RequestOptions = {},
  adjust: (request: ResolveRequestBody) => void = () => {},
): Promise<Answer> {
  const request = resolveRequestFor(entities, { requestId: "req-entities-1", correlationId: "corr-entities-1", ...options });
  adjust(request);
  const s = await startAdapter({ api, now: () => NOW });
  try {
    const reply = await postResolve(s.base, request);
    return { api, request, reply, body: okBody(reply) };
  } finally {
    await s.close();
  }
}

/** The SPE site and the ASR 9010 site in one fake Episteme, so two real pairs can be asked for in one request. */
function twoSites(): FakeApi {
  const api = new FakeApi();
  speSite(api);
  lpeSite(api);
  return api;
}

/** Contract section 5: the envelope status is the most severe outcome, in this order. */
const SEVERITY_ORDER = ["unavailable", "stale", "not-found", "ambiguous", "needs-enrichment", "partial", "pending", "ok"];
/** The issue codes the platform harness reads as a degraded answer (RESP_STATUS_SEVERITY). */
const DEGRADING = new Set(["truncated", "unsupported-knowledge", "part-unavailable", "stale"]);
const RESOLUTIONS = new Set(["resolved", "ambiguous", "not-found", "needs-enrichment"]);
const SEVERITIES = new Set(["info", "warning", "error"]);
/** The schema's maxLength counts Unicode characters (code points), not UTF-16 units: an emoji is one. */
const codePoints = (value: string): number => [...value].length;
const isText = (value: unknown, max = 256): boolean => typeof value === "string" && codePoints(value) >= 1 && codePoints(value) <= max;

/**
 * The rules of the response schema (contract v1) for what this change writes: the identity echo and no operation or
 * contractVersion member, the entity results, the unresolved hints, the issues, which statuses carry kpVersion and
 * knowledge, and the two cross-rules of the platform harness about truncated and degraded answers. Empty when the
 * answer fits them.
 */
function schemaProblems({ body, request }: Answer): string[] {
  const out: string[] = [];
  const refs = new Set(request.scope.entities.map((e) => String(e.ref)));
  if (JSON.stringify(echoOf(body)) !== JSON.stringify(echoOf(request))) out.push("the identity is not echoed");
  for (const member of ["operation", "contractVersion"]) {
    if (Object.hasOwn(body, member)) out.push(`the answer has a ${member} member`);
  }
  if (!isText(body.status, 32)) out.push("status is not text of 1 to 32 characters");
  (body.entities ?? []).forEach((entity, i) => {
    if (!isText(entity.ref)) out.push(`entities[${i}].ref is not text of 1 to 256 characters`);
    if (!RESOLUTIONS.has(String(entity.resolution))) out.push(`entities[${i}].resolution is ${String(entity.resolution)}`);
    (entity.members ?? []).forEach((member, j) => {
      if (!isText(member.id)) out.push(`entities[${i}].members[${j}].id is not text of 1 to 256 characters`);
      if (!RESOLUTIONS.has(String(member.resolution))) out.push(`entities[${i}].members[${j}].resolution is ${String(member.resolution)}`);
    });
  });
  (body.unresolved ?? []).forEach((item, i) => {
    if (!refs.has(String(item.ref))) out.push(`unresolved[${i}].ref names no request entity`);
    if (!Array.isArray(item.enrichmentHints) || item.enrichmentHints.length === 0 || !item.enrichmentHints.every((h) => isText(h, 512))) {
      out.push(`unresolved[${i}].enrichmentHints is not a list of hints`);
    }
  });
  (body.issues ?? []).forEach((issue, i) => {
    if (!isText(issue.code)) out.push(`issues[${i}].code is not text`);
    if (!SEVERITIES.has(String(issue.severity))) out.push(`issues[${i}].severity is ${String(issue.severity)}`);
    if (issue.ref !== undefined && !refs.has(issue.ref)) out.push(`issues[${i}].ref ${issue.ref} names no request entity`);
    if (issue.id !== undefined && !isText(issue.id)) out.push(`issues[${i}].id is not text of 1 to 256 characters`);
    if (typeof issue.message !== "string" || codePoints(issue.message) > 512) out.push(`issues[${i}].message is not text of at most 512 characters`);
  });
  const grounded = body.status === "ok" || body.status === "partial";
  if (grounded !== (body.kpVersion !== undefined)) out.push(`kpVersion is ${body.kpVersion === undefined ? "missing" : "present"} on ${String(body.status)}`);
  if (grounded !== (body.knowledge !== undefined)) out.push(`knowledge is ${body.knowledge === undefined ? "missing" : "present"} on ${String(body.status)}`);
  const codes = (body.issues ?? []).map((issue) => String(issue.code));
  // the platform harness's cross-rules RESP_TRUNCATED_NOT_PARTIAL and RESP_STATUS_SEVERITY
  if (codes.includes("truncated") && body.completeness !== "partial") out.push("a truncated issue requires completeness partial");
  const degraded = body.completeness === "partial" || codes.some((code) => DEGRADING.has(code));
  if (degraded && SEVERITY_ORDER.indexOf(String(body.status)) > SEVERITY_ORDER.indexOf("partial")) {
    out.push("a partial or degraded answer is at least as severe as partial");
  }
  if (body.status === "ok") {
    if (body.completeness !== "complete") out.push("an ok answer is complete");
    if (!(body.entities ?? []).every((e) => e.resolution === "resolved")) out.push("an ok answer resolves every entity");
  }
  return out;
}

/**
 * Every answer: HTTP 200, the schema's rules, no X-Cache header when it carries no knowledge, and, unless the answer
 * is `unavailable` (which keeps today's shape, with no entity results), one result per request entity, in request
 * order, and one hint in unresolved[] for each needs-enrichment result.
 */
function assertAnswer(answer: Answer): void {
  assert.deepEqual(schemaProblems(answer), [], `the answer breaks the response schema: ${answer.reply.text.slice(0, 400)}`);
  if (answer.body.status !== "ok" && answer.body.status !== "partial") {
    assert.equal(answer.reply.headers["x-cache"], undefined, "no X-Cache header on an answer that carries no knowledge");
  }
  if (answer.body.status === "unavailable") return;
  assert.deepEqual(
    (answer.body.entities ?? []).map((e) => e.ref),
    answer.request.scope.entities.map((e) => e.ref),
    "one result per request entity, in request order",
  );
  assertHints(answer);
}

/**
 * Every needs-enrichment result has a hint in unresolved[], in the shape the adapter writes for a needs-enrichment
 * outcome: exactly { ref, enrichmentHints: [one non-empty text] }. Counted per ref, since two entities may share one.
 */
function assertHints(answer: Answer): void {
  const unresolved = answer.body.unresolved ?? [];
  for (const item of unresolved) {
    assert.deepEqual(Object.keys(item).sort(), ["enrichmentHints", "ref"], "an unresolved item holds a ref and its hints, nothing else");
    assert.ok(
      Array.isArray(item.enrichmentHints) && item.enrichmentHints.length === 1 && typeof item.enrichmentHints[0] === "string" && item.enrichmentHints[0] !== "",
      `one non-empty hint for ${String(item.ref)}: ${JSON.stringify(item.enrichmentHints)}`,
    );
  }
  assert.deepEqual(
    unresolved.map((item) => item.ref).sort(),
    (answer.body.entities ?? []).filter((e) => e.resolution === "needs-enrichment").map((e) => e.ref).sort(),
    "one hint for each needs-enrichment result",
  );
}

/** The issues the pair's own grounded answer writes when it is partial; a needs-enrichment or not-found answer drops them. */
const PAIR_ISSUES = new Set(["truncated", "unplaced-links", "id-too-long", "unsupported-knowledge"]);

/**
 * An answer that carries no knowledge (every needs-enrichment, not-found or unavailable answer): no knowledge, no
 * kpVersion, no completeness, none of the pair's own degrading issues, and no X-Cache header.
 */
function assertKnowledgeFree({ body, reply }: Answer): void {
  assert.equal(Object.hasOwn(body, "knowledge"), false, "no knowledge on a status that is not ok or partial");
  assert.equal(Object.hasOwn(body, "kpVersion"), false, "no kpVersion on a status that is not ok or partial");
  assert.equal(Object.hasOwn(body, "completeness"), false, "no completeness on a status that is not ok or partial");
  assert.deepEqual(
    (body.issues ?? []).filter((issue) => PAIR_ISSUES.has(String(issue.code))),
    [],
    "the pair's own degrading issues are dropped: no knowledge is sent, so nothing is truncated",
  );
  assert.equal(reply.headers["x-cache"], undefined, "no X-Cache header on an answer that carries no knowledge");
}

const resultOf = (answer: Answer, index: number): EntityResult => {
  const result = answer.body.entities?.[index];
  assert.ok(result, `entities[${index}] is missing; entities: ${JSON.stringify(answer.body.entities)}`);
  return result;
};

const issuesWith = (body: ResolveResponseBody, code: string, ref: string) =>
  (body.issues ?? []).filter((issue) => issue.code === code && issue.ref === ref);

/**
 * The entity at `index` was not admitted: its result is exactly { ref, resolution: "needs-enrichment" } with no
 * members, since none was looked up, and one error issue with this domain code carries its ref. (Its hint in
 * unresolved[] is checked for every answer by assertAnswer.)
 */
function assertNotAdmitted(answer: Answer, index: number, code: string): void {
  const ref = String(answer.request.scope.entities[index]?.ref);
  assert.deepEqual(resultOf(answer, index), { ref, resolution: "needs-enrichment" }, `entities[${index}] is a plain needs-enrichment result`);
  const issues = issuesWith(answer.body, code, ref);
  assert.equal(issues.length, 1, `exactly one ${code} issue for ${ref}; issues: ${JSON.stringify(answer.body.issues)}`);
  assert.equal(issues[0]?.severity, "error");
  assert.ok(isText(issues[0]?.message, 512), "the issue says why");
}

/** The issues of an answer as sorted "code:ref" strings: exactly which issues were written, and for which entity. */
const issueKeys = (body: ResolveResponseBody): string[] => (body.issues ?? []).map((issue) => `${issue.code}:${issue.ref}`).sort();

/** The entity result a one-pair request for these boxes gets today, and the Episteme calls it makes. */
async function onePair(api: FakeApi, boxes: readonly string[], options: RequestOptions = {}) {
  const alone = await ask(api, [pairEntity("s1", boxes)], options);
  return { entity: resultOf(alone, 0), calls: [...alone.api.calls], body: alone.body };
}

// ---------------------------------------------------------------------------------------------------------------

describe("an entity that is not admitted because it is not a device pair of two boxes: needs-enrichment, unsupported-entity", () => {
  const CASES: Array<[string, Entity]> = [
    ["another entity kind, given by term", locationEntity("e1")],
    [
      "another entity kind, given by members",
      { ref: "e1", kind: "site-group", role: "migration-source", members: [{ id: SPE[0] }, { id: SPE[1] }] },
    ],
    ["a device-pair given by term", { ref: "e1", kind: "device-pair", role: "migration-source", term: SPE[0] }],
    ["a device-pair given by id", { ref: "e1", kind: "device-pair", role: "migration-source", id: SPE[0] }],
    ["a device-pair with one member", pairEntity("e1", [SPE[0]])],
    ["a device-pair with three members", pairEntity("e1", [SPE[0], SPE[1], "S3NR-SPE-203"])],
  ];
  for (const [what, entity] of CASES) {
    it(`${what}: HTTP 200, needs-enrichment, its own result, issue unsupported-entity, a hint, and no Episteme call`, async () => {
      const answer = await ask(speSite().api, [entity]);
      assertAnswer(answer);
      assert.equal(answer.body.status, "needs-enrichment");
      assertNotAdmitted(answer, 0, "unsupported-entity");
      assertKnowledgeFree(answer);
      assert.deepEqual(answer.api.calls, [], "an entity that is not admitted never reaches Episteme");
    });
  }
});

describe("an entity that is not admitted because of a member id: needs-enrichment, invalid-box-id", () => {
  const CASES: Array<[string, readonly string[]]> = [
    ["a member id with a path in it", [SPE[0], "../../etc/passwd"]],
    ["a member id with a space in it", [SPE[0], "S3NR SPE 202"]],
    ["the first member id with a space in it", ["S3NR SPE 201", SPE[1]]],
    ["a member id of 2 characters", [SPE[0], "ab"]],
    ["a member id of 65 characters", [SPE[0], "a".repeat(65)]],
    ["a member id of 256 characters, the longest the request schema allows", [SPE[0], "a".repeat(256)]],
    ["one box twice", [SPE[0], SPE[0]]],
    ["one box twice with its letter case changed", [SPE[0], SPE[0].toLowerCase()]],
  ];
  for (const [what, boxes] of CASES) {
    it(`${what}: HTTP 200, needs-enrichment, its own result, issue invalid-box-id, and no Episteme call`, async () => {
      const answer = await ask(speSite().api, [pairEntity("s1", boxes)]);
      assertAnswer(answer);
      assert.equal(answer.body.status, "needs-enrichment");
      assertNotAdmitted(answer, 0, "invalid-box-id");
      assertKnowledgeFree(answer);
      assert.deepEqual(answer.api.calls, [], "a pair with an invalid box id never reaches Episteme");
    });
  }
});

describe("a ref an earlier entity already used: needs-enrichment for the later entity, duplicate-ref", () => {
  it("a later pair that repeats the ref of an earlier location: the pair is not admitted, duplicate-ref, and no Episteme call", async () => {
    const answer = await ask(speSite().api, [locationEntity("s1"), pairEntity("s1", SPE)]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertNotAdmitted(answer, 0, "unsupported-entity");
    assertNotAdmitted(answer, 1, "duplicate-ref");
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, [], "the repeated ref is refused before any Episteme call");
  });

  it("a later pair that repeats the ref of an earlier pair with an invalid box id: duplicate-ref for the later one", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", [SPE[0], "S3NR SPE 202"]), pairEntity("s1", SPE)]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertNotAdmitted(answer, 0, "invalid-box-id");
    assertNotAdmitted(answer, 1, "duplicate-ref");
    assert.deepEqual(answer.api.calls, []);
  });

  it("the earlier entity keeps its own result: a grounded pair, then a location with the same ref", async () => {
    const alone = await onePair(speSite().api, SPE);
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), locationEntity("s1")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(resultOf(answer, 0), alone.entity, "the first entity is grounded as a one-pair request is");
    assertNotAdmitted(answer, 1, "unsupported-entity"); // a location that repeats a ref is unsupported-entity first
    assert.deepEqual(answer.api.calls, alone.calls, "only the earlier pair reaches Episteme");
    assertKnowledgeFree(answer);
  });
});

// The reasons are tried in this order and the first that applies wins; only its issue is written for the entity. All
// six pairs of reasons can overlap, so each has a test: the three adjacent pairs first (unsupported-entity with
// invalid-box-id, invalid-box-id with duplicate-ref, duplicate-ref with entity-limit), then the three that are not.
describe("an entity that fails for several reasons: the first of unsupported-entity, invalid-box-id, duplicate-ref, entity-limit wins", () => {
  it("unsupported-entity before invalid-box-id: a pair of three members, one id with a space in it", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", [SPE[0], SPE[1], "S3NR SPE 203"])]);
    assertAnswer(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:s1"]);
    assertNotAdmitted(answer, 0, "unsupported-entity");
  });

  it("unsupported-entity before invalid-box-id: a device-pair of one member whose id has a space in it", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", ["S3NR SPE 201"])]);
    assertAnswer(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:s1"]);
  });

  it("unsupported-entity before invalid-box-id: another kind whose two members are one box twice", async () => {
    const answer = await ask(speSite().api, [{ ref: "e1", kind: "site-group", role: "migration-source", members: [{ id: SPE[0] }, { id: SPE[0] }] }]);
    assertAnswer(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:e1"]);
  });

  it("invalid-box-id before duplicate-ref: a pair with a space in an id that repeats an earlier ref", async () => {
    const answer = await ask(speSite().api, [locationEntity("s1"), pairEntity("s1", [SPE[0], "S3NR SPE 202"])]);
    assertAnswer(answer);
    assert.deepEqual(issueKeys(answer.body), ["invalid-box-id:s1", "unsupported-entity:s1"], "the later pair has invalid-box-id only");
    assert.deepEqual(answer.api.calls, []);
  });

  it("duplicate-ref before entity-limit: a second pair that repeats the ref of the grounded first pair", async () => {
    const alone = await onePair(speSite().api, SPE);
    const answer = await ask(twoSites(), [pairEntity("s1", SPE), pairEntity("s1", ASR)]);
    assertAnswer(answer);
    assert.deepEqual(resultOf(answer, 0), alone.entity);
    assertNotAdmitted(answer, 1, "duplicate-ref");
    assert.deepEqual(issueKeys(answer.body), ["duplicate-ref:s1"], "the second pair has duplicate-ref only, not entity-limit");
    assert.deepEqual(answer.api.calls, alone.calls, "only the first pair reaches Episteme");
  });

  it("unsupported-entity before duplicate-ref: a location that repeats an earlier ref", async () => {
    const answer = await ask(speSite().api, [locationEntity("s1"), locationEntity("s1", "Southport")]);
    assertAnswer(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:s1", "unsupported-entity:s1"], "each location has unsupported-entity only");
  });

  it("unsupported-entity before entity-limit: a device-pair of one member after the grounded pair", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), pairEntity("s2", [SPE[0]])]);
    assertAnswer(answer);
    assertNotAdmitted(answer, 1, "unsupported-entity");
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:s2"]);
  });

  it("invalid-box-id before entity-limit: a pair with a space in an id after the grounded pair", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), pairEntity("s2", [SPE[0], "S3NR SPE 202"])]);
    assertAnswer(answer);
    assertNotAdmitted(answer, 1, "invalid-box-id");
    assert.deepEqual(issueKeys(answer.body), ["invalid-box-id:s2"]);
  });
});

describe("a second or later device-pair: needs-enrichment, entity-limit (one pair per request for now)", () => {
  it("two pairs at two sites: the first is grounded, the second is entity-limit and never reaches Episteme", async () => {
    const alone = await onePair(speSite().api, SPE);
    const answer = await ask(twoSites(), [pairEntity("s1", SPE), pairEntity("s2", ASR)]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(resultOf(answer, 0), alone.entity);
    assertNotAdmitted(answer, 1, "entity-limit");
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, alone.calls, "Episteme is asked about the first pair only");
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0);
  });

  it("three pairs: the second and the third are both entity-limit", async () => {
    const answer = await ask(twoSites(), [pairEntity("s1", SPE), pairEntity("s2", ASR), pairEntity("s3", ["S3NR-SPE-203", "S3NR-SPE-206"])]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.equal(resultOf(answer, 0).resolution, "resolved");
    assertNotAdmitted(answer, 1, "entity-limit");
    assertNotAdmitted(answer, 2, "entity-limit");
  });

  it("the same pair again under another ref is a second device-pair too: entity-limit, and one lookup of each box", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), pairEntity("s2", SPE)]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.equal(resultOf(answer, 0).resolution, "resolved");
    assertNotAdmitted(answer, 1, "entity-limit");
    assert.equal(answer.api.countCalls(`device:${SPE[0]}`), 1);
    assert.equal(answer.api.countCalls(`device:${SPE[1]}`), 1);
  });

  it("the second pair is not looked up even when it would not ground: entity-limit, not not-found", async () => {
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), pairEntity("s2", [SPE[0], "S3NR-SPE-299"])]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertNotAdmitted(answer, 1, "entity-limit");
    assert.equal(answer.api.countCalls("device:S3NR-SPE-299"), 0);
  });

  it("the first pair uses the limit even when it does not ground: the later pair is entity-limit and the status is not-found", async () => {
    const answer = await ask(twoSites(), [pairEntity("s1", [SPE[0], "S3NR-SPE-299"]), pairEntity("s2", ASR)]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "not-found");
    assert.equal(resultOf(answer, 0).resolution, "not-found");
    assertNotAdmitted(answer, 1, "entity-limit");
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`), 0);
  });

  it("a device-pair that is not admitted does not use up the limit: the next admissible pair is grounded", async () => {
    const alone = await onePair(speSite().api, SPE);
    const answer = await ask(speSite().api, [pairEntity("s0", [SPE[0]]), pairEntity("s1", SPE)]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertNotAdmitted(answer, 0, "unsupported-entity");
    assert.deepEqual(resultOf(answer, 1), alone.entity, "the admissible pair is grounded as a one-pair request is");
    assert.equal(issuesWith(answer.body, "entity-limit", "s1").length, 0);
    assert.deepEqual(answer.api.calls, alone.calls);
  });

  it("a pair with an invalid box id does not use up the limit either", async () => {
    const answer = await ask(speSite().api, [pairEntity("s0", [SPE[0], "S3NR SPE 202"]), pairEntity("s1", SPE)]);
    assertAnswer(answer);
    assertNotAdmitted(answer, 0, "invalid-box-id");
    assert.equal(resultOf(answer, 1).resolution, "resolved");
    assert.equal(issuesWith(answer.body, "entity-limit", "s1").length, 0);
  });
});

describe("every schema-valid entity gets its own result, in request order, and none stops the others", () => {
  it("a location, a pair, a location: three results in order, only the pair resolved", async () => {
    const answer = await ask(speSite().api, [locationEntity("e1"), pairEntity("s1", SPE), locationEntity("e3", "Southport")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(
      (answer.body.entities ?? []).map((e) => [e.ref, e.resolution]),
      [
        ["e1", "needs-enrichment"],
        ["s1", "resolved"],
        ["e3", "needs-enrichment"],
      ],
    );
    assertNotAdmitted(answer, 0, "unsupported-entity");
    assertNotAdmitted(answer, 2, "unsupported-entity");
    assert.equal((answer.body.issues ?? []).filter((issue) => issue.ref === "s1").length, 0, "the grounded pair has no issue");
    assertKnowledgeFree(answer);
  });

  it("one entity of every outcome, five in all: a result each, in order", async () => {
    const answer = await ask(twoSites(), [
      pairEntity("s0", ["S3NR SPE 201", SPE[1]]),
      locationEntity("e1"),
      pairEntity("s2", SPE),
      pairEntity("s3", ASR),
      pairEntity("s4", [SPE[0]]),
    ]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(
      (answer.body.entities ?? []).map((e) => e.resolution),
      ["needs-enrichment", "needs-enrichment", "resolved", "needs-enrichment", "needs-enrichment"],
    );
    assertNotAdmitted(answer, 0, "invalid-box-id");
    assertNotAdmitted(answer, 1, "unsupported-entity");
    assertNotAdmitted(answer, 3, "entity-limit");
    assertNotAdmitted(answer, 4, "unsupported-entity");
    assert.equal(answer.api.countCalls(`device:${ASR[0]}`), 0, "only the admitted pair reaches Episteme");
  });

  for (const [site, make, boxes] of [
    ["SPE", () => speSite().api, SPE],
    ["ASR 9010", () => lpeSite().api, ASR],
  ] as const) {
    it(`${site}: the first admissible pair is grounded exactly as a one-pair request is: the same Episteme calls in the same order, the same entity result`, async () => {
      const alone = await onePair(make(), boxes);
      assert.ok(alone.calls.length > 0);
      const answer = await ask(make(), [locationEntity("e0"), pairEntity("s1", boxes), locationEntity("e2")]);
      assertAnswer(answer);
      assert.deepEqual(answer.api.calls, alone.calls);
      assert.deepEqual(resultOf(answer, 1), alone.entity);
    });
  }
});

describe("the envelope status is the most severe outcome; knowledge and kpVersion only on ok and partial", () => {
  it("a grounded pair beside an entity that is not admitted: needs-enrichment, and the pair's knowledge is not sent", async () => {
    const alone = await onePair(speSite().api, SPE);
    assert.equal(alone.body.status, "ok", "the pair alone is ok, with knowledge");
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), locationEntity("e2")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
    assert.deepEqual(resultOf(answer, 0), alone.entity);
  });

  // The pair's own degrading issues are dropped from a needs-enrichment answer: no knowledge is sent, so nothing is
  // truncated, and the answer carries no completeness, as every answer that is not ok or partial.
  it("a partial pair (truncated) beside an entity that is not admitted: needs-enrichment, no knowledge, kpVersion, completeness or truncated issue", async () => {
    const alone = await onePair(lpeSite().api, ASR, { maxCandidates: 5 });
    assert.equal(alone.body.status, "partial", "the pair alone is partial (truncated by maxCandidates)");
    assert.ok(alone.body.issues?.some((issue) => issue.code === "truncated"), "and says so with a truncated issue");
    const answer = await ask(lpeSite().api, [pairEntity("s1", ASR), locationEntity("e2")], { maxCandidates: 5 });
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
    assert.deepEqual(resultOf(answer, 0), alone.entity);
    assertNotAdmitted(answer, 1, "unsupported-entity");
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:e2"], "the truncated issue is dropped");
  });

  it("a pair with an unsupported knowledge kind beside an entity that is not admitted: the unsupported-knowledge issue is dropped", async () => {
    const withSla = (request: ResolveRequestBody) => {
      request.knowledgeRequired = [...request.knowledgeRequired, "sla"];
    };
    const alone = await ask(speSite().api, [pairEntity("s1", SPE)], {}, withSla);
    assert.equal(alone.body.status, "partial", "the pair alone is partial");
    assert.ok(alone.body.issues?.some((issue) => issue.code === "unsupported-knowledge"));
    const answer = await ask(speSite().api, [pairEntity("s1", SPE), locationEntity("e2")], {}, withSla);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:e2"]);
  });

  it("a pair with links that cannot be placed beside an entity that is not admitted: the unplaced-links issue is dropped", async () => {
    const aloneSite = unplacedSite("SPE", "no-device-name");
    const alone = await ask(aloneSite.api, [pairEntity("s1", aloneSite.boxes)]);
    assert.equal(alone.body.status, "partial", "the pair alone is partial");
    assert.ok(alone.body.issues?.some((issue) => issue.code === "unplaced-links"));
    const site = unplacedSite("SPE", "no-device-name");
    const answer = await ask(site.api, [pairEntity("s1", site.boxes), locationEntity("e2")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:e2"]);
  });

  it("a pair with an id over 256 characters beside an entity that is not admitted: the id-too-long issue is dropped", async () => {
    const aloneSite = longIdSite("SPE", { serviceName: 300, portId: 300 });
    const alone = await ask(aloneSite.api, [pairEntity("s1", aloneSite.boxes)]);
    assert.equal(alone.body.status, "partial", "the pair alone is partial");
    assert.ok(alone.body.issues?.some((issue) => issue.code === "id-too-long"));
    const site = longIdSite("SPE", { serviceName: 300, portId: 300 });
    const answer = await ask(site.api, [pairEntity("s1", site.boxes), locationEntity("e2")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
    assert.deepEqual(issueKeys(answer.body), ["unsupported-entity:e2"]);
  });

  for (const [order, entities] of [
    ["the pair first", [pairEntity("s1", [SPE[0], "S3NR-SPE-299"]), locationEntity("e2")]],
    ["the pair last", [locationEntity("e1"), pairEntity("s1", [SPE[0], "S3NR-SPE-299"])]],
  ] as const) {
    it(`a pair with a box Episteme does not hold beside an entity that is not admitted (${order}): not-found, each with its own result`, async () => {
      const alone = await onePair(speSite().api, [SPE[0], "S3NR-SPE-299"]);
      assert.equal(alone.body.status, "not-found");
      const answer = await ask(speSite().api, [...entities]);
      assertAnswer(answer);
      assert.equal(answer.body.status, "not-found", "not-found is more severe than needs-enrichment");
      assertKnowledgeFree(answer);
      const pairIndex = entities.findIndex((e) => e.kind === "device-pair");
      const locationIndex = 1 - pairIndex;
      assert.deepEqual(resultOf(answer, pairIndex), alone.entity);
      assert.equal(issuesWith(answer.body, "box-not-found", "s1").length, 1);
      assertNotAdmitted(answer, locationIndex, "unsupported-entity");
    });
  }

  it("Episteme failing for the admitted pair beside an entity that is not admitted: today's unavailable answer, with only kp-unavailable", async () => {
    const { api } = speSite();
    api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const answer = await ask(api, [pairEntity("s1", SPE), locationEntity("e2")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "unavailable", "unavailable is the most severe outcome");
    // today's unavailable answer, unchanged: no entity results, no hints, and the one kp-unavailable issue
    assert.equal(Object.hasOwn(answer.body, "entities"), false, "an unavailable answer has no entity results");
    assert.equal(Object.hasOwn(answer.body, "unresolved"), false, "an unavailable answer has no hints");
    assert.deepEqual((answer.body.issues ?? []).map((issue) => issue.code), ["kp-unavailable"]);
    assertKnowledgeFree(answer);
  });
});

describe("a request whose entities are all not admitted: zero Episteme calls, needs-enrichment, one result per entity", () => {
  it("four entities, each for its own reason", async () => {
    const answer = await ask(twoSites(), [
      locationEntity("e1"),
      pairEntity("s2", [SPE[0], SPE[1], "S3NR-SPE-203"]),
      pairEntity("s3", [SPE[0], "S3NR SPE 202"]),
      pairEntity("s3", SPE),
    ]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.equal(answer.body.entities?.length, 4, "one result per entity");
    assertNotAdmitted(answer, 0, "unsupported-entity");
    assertNotAdmitted(answer, 1, "unsupported-entity");
    assertNotAdmitted(answer, 2, "invalid-box-id");
    assertNotAdmitted(answer, 3, "duplicate-ref");
    assertKnowledgeFree(answer);
    assert.deepEqual(answer.api.calls, [], "not one Episteme call");
  });

  it("two locations: one result each, in order, with no Episteme call", async () => {
    const answer = await ask(speSite().api, [locationEntity("e1"), locationEntity("e2", "Southport")]);
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assert.deepEqual(
      (answer.body.entities ?? []).map((e) => [e.ref, e.resolution]),
      [
        ["e1", "needs-enrichment"],
        ["e2", "needs-enrichment"],
      ],
    );
    assert.deepEqual(answer.api.calls, []);
  });
});
