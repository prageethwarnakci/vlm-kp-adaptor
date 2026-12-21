// The in-process check of an answer in context-helpers.ts (schemaProblems, assertAnswer), which the failure-injection and
// context tests use on every answer (review finding CR-003). It is a partial check of the response schema, so these tests
// pin both sides: a clean answer of every status reports nothing, and an answer that breaks the schema in one place
// (kpVersion.generatedAt that is not a date-time, a missing required member of kpVersion, and the other rules the check
// takes) is named. The platform harness is the full check and rejects the same answers; the opt-in test of that is in
// context-failure-injection.test.ts, which reads the same table (brokenAnswers). The date-time rule of
// kpVersion.generatedAt and observedAt is the harness's own (isHarnessDateTime): it takes what the harness takes, a leap
// second and a space between the date and the time included (review finding CR-004), and the table of values
// (DATE_TIME_SAMPLES) is pinned here and compared with the harness itself in the same opt-in test.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isHarnessDateTime, isRfc3339DateTime, locationEntity, pairEntity } from "./contract-helpers.ts";
import {
  ASR,
  ask,
  assertAnswer,
  type Asked,
  brokenAnswers,
  contextOnly,
  contextRequest,
  DATE_TIME_SAMPLES,
  pairsContext,
  schemaProblems,
  SPE,
  twoSites,
  withDateTime,
} from "./context-helpers.ts";
import { DEFAULT_GRAPH, FakeApi } from "./helpers.ts";
import { upstream } from "../src/errors.ts";

/** An `ok` answer to scope and context naming one pair: an entity result, a tree with readings and a kpVersion. */
const goodAnswer = (): Promise<Asked> => ask(twoSites(), contextRequest(pairsContext(SPE), { entities: [pairEntity("s1", SPE)] }));

/** The same answer, as an `Asked`, with this body written as its reply. */
const withBody = (answer: Asked, body: unknown): Asked => ({
  ...answer,
  body: body as Asked["body"],
  reply: { ...answer.reply, text: JSON.stringify(body) },
});

describe("schemaProblems and assertAnswer: a clean answer reports nothing", () => {
  it("an ok answer, to scope and context and to a context alone", async () => {
    for (const request of [
      contextRequest(pairsContext(SPE), { entities: [pairEntity("s1", SPE)] }),
      contextOnly([SPE]),
    ]) {
      const answer = await ask(twoSites(), request);
      assert.equal(answer.body.status, "ok");
      assert.deepEqual(schemaProblems(answer.body, answer.request), []);
      assertAnswer(answer);
    }
  });

  it("needs-enrichment, not-found, unavailable and partial answers", async () => {
    const down = new FakeApi();
    down.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const cases: Array<[string, Asked]> = [
      ["needs-enrichment", await ask(twoSites(), contextRequest(pairsContext(SPE), { entities: [locationEntity("e1")] }))],
      ["not-found", await ask(twoSites(), contextOnly([[SPE[0], "S3NR-SPE-299"]]))],
      ["unavailable", await ask(down, contextOnly([SPE]))],
      ["partial", await ask(twoSites(), contextOnly([ASR], { maxCandidates: 5 }))],
    ];
    for (const [status, answer] of cases) {
      assert.equal(answer.body.status, status);
      assert.deepEqual(schemaProblems(answer.body, answer.request), [], status);
      assertAnswer(answer);
    }
  });

  it("an answer on a graph of another data date is as clean as any", async () => {
    const api = twoSites();
    api.reload({ ...DEFAULT_GRAPH, dataAsOf: "2028-02-29" });
    const answer = await ask(api, contextOnly([SPE]));
    assert.equal(answer.body.kpVersion?.version, "2028-02-29");
    assert.deepEqual(schemaProblems(answer.body, answer.request), []);
  });
});

describe("schemaProblems and assertAnswer: an answer that breaks the response schema is named", () => {
  it("kpVersion.generatedAt of 'not-a-date' is the one problem reported, and assertAnswer fails on it", async () => {
    const good = await goodAnswer();
    const body = JSON.parse(good.reply.text) as { kpVersion: Record<string, unknown> };
    body.kpVersion.generatedAt = "not-a-date";
    assert.deepEqual(schemaProblems(body as Asked["body"], good.request), ['kpVersion.generatedAt is not an RFC 3339 date-time: "not-a-date"']);
    assert.throws(() => assertAnswer(withBody(good, body)), /the answer breaks the response schema/);
  });

  it("a kpVersion without a required member reports it, and assertAnswer fails on it", async () => {
    const good = await goodAnswer();
    for (const member of ["configId", "version", "generatedAt", "validForSeconds"]) {
      const body = JSON.parse(good.reply.text) as { kpVersion: Record<string, unknown> };
      delete body.kpVersion[member];
      assert.deepEqual(schemaProblems(body as Asked["body"], good.request), [`kpVersion.${member} is missing`]);
      assert.throws(() => assertAnswer(withBody(good, body)), /the answer breaks the response schema/, member);
    }
  });

  it("a kpVersion that is not an object is reported, not read", async () => {
    const good = await goodAnswer();
    for (const kpVersion of [null, "2026-12-05", [], 7]) {
      const problems = schemaProblems({ ...good.body, kpVersion } as Asked["body"], good.request);
      assert.deepEqual(problems, ["kpVersion is not an object"], JSON.stringify(kpVersion));
    }
  });

  it("each of the answers in the shared table of broken answers is named by the check, and fails assertAnswer", async () => {
    const good = await goodAnswer();
    const table = brokenAnswers(good.body);
    assert.ok(table.length >= 10, "the table holds the rules this check takes");
    for (const answer of table) {
      const problems = schemaProblems(answer.body, good.request);
      assert.ok(problems.length > 0, `${answer.name}: no problem reported`);
      assert.ok(problems.some((problem) => problem.includes(answer.names)), `${answer.name}: no problem names ${answer.names}: ${JSON.stringify(problems)}`);
      assert.throws(() => assertAnswer(withBody(good, answer.body)), /the answer breaks the response schema/, answer.name);
    }
  });

  it("the other bounds of the response schema: text lengths, closed lists and numbers", async () => {
    const good = await goodAnswer();
    const mutations: Array<[string, (body: Record<string, any>) => void, string]> = [
      ["a node's resourceId is empty", (b) => void (b.knowledge.resources[0].resourceId = ""), "resourceId"],
      ["a node's resourceType is over 256 characters", (b) => void (b.knowledge.resources[0].resourceType = "t".repeat(257)), "resourceType"],
      ["a node's roles is not a list of text", (b) => void (b.knowledge.resources[0].roles = [1]), "roles"],
      ["a node's attribute is over 512 characters", (b) => void (b.knowledge.resources[0].attributes = { a: "x".repeat(513) }), "attributes"],
      ["a node's sla is not a map of numbers", (b) => void (b.knowledge.resources[0].sla = { latency: "fast" }), "sla"],
      ["a node's link has no type", (b) => void (b.knowledge.resources[0].relationships = [{ resourceId: "x" }]), "relationships"],
      ["the profile's resource type description is over 512 characters", (b) => void (b.knowledge.profile.resourceTypes.Zzz = "d".repeat(513)), "profile.resourceTypes"],
      ["a relationship type has an empty meaning", (b) => void (b.knowledge.profile.relationshipTypes.Zzz = { meaning: "" }), "profile.relationshipTypes.Zzz.meaning"],
      ["an entity's id is empty", (b) => void (b.entities[0].id = ""), "entities[0].id"],
      ["an entity's displayName is over 256 characters", (b) => void (b.entities[0].displayName = "n".repeat(257)), "entities[0].displayName"],
      ["an entity's members is not a list", (b) => void (b.entities[0].members = "a"), "entities[0].members"],
      ["an entity's candidate has no id", (b) => void (b.entities[0].candidates = [{ displayName: "x" }]), "candidates[0].id"],
    ];
    for (const [name, change, names] of mutations) {
      const body = JSON.parse(good.reply.text) as Record<string, any>;
      change(body);
      const problems = schemaProblems(body as Asked["body"], good.request);
      assert.ok(problems.some((problem) => problem.includes(names)), `${name}: no problem names ${names}: ${JSON.stringify(problems)}`);
    }
  });

  it("a text that is long only in UTF-16 units still fits: lengths are counted in characters", async () => {
    const good = await goodAnswer();
    const body = JSON.parse(good.reply.text) as Record<string, any>;
    body.knowledge.resources[0].attributes = { emoji: "\u{1F600}".repeat(512) };
    assert.deepEqual(schemaProblems(body as Asked["body"], good.request), []);
    body.knowledge.resources[0].attributes = { emoji: "\u{1F600}".repeat(513) };
    assert.equal(schemaProblems(body as Asked["body"], good.request).length, 1);
  });
});

describe("isHarnessDateTime, which the check uses for kpVersion.generatedAt and observedAt", () => {
  // the table holds the harness's own verdict on each value; the opt-in test in context-failure-injection.test.ts asks the harness again
  for (const [value, takes] of DATE_TIME_SAMPLES) {
    it(`${JSON.stringify(value)} is ${takes ? "a date-time" : "not a date-time"}, as the harness has it`, () => {
      assert.equal(isHarnessDateTime(value), takes);
    });
  }

  it("the table holds every kind of value that matters: values taken and refused, and the leap second, the space and the long fraction", () => {
    const taken = DATE_TIME_SAMPLES.filter(([, takes]) => takes).map(([value]) => value);
    assert.ok(taken.length >= 20 && DATE_TIME_SAMPLES.length - taken.length >= 30, "values on both sides");
    for (const value of ["2016-12-31T23:59:60Z", "2024-01-01 00:00:00Z", "2026-12-05t10:00:00z"]) assert.ok(taken.includes(value), `${value} is taken`);
    assert.ok(DATE_TIME_SAMPLES.some(([value, takes]) => value === "2026-12-05T12:34:59.999999999999999999Z" && !takes), "the long fraction is refused");
    assert.ok(DATE_TIME_SAMPLES.some(([value]) => typeof value !== "string"), "a value that is not text");
  });

  it("takes the leap second and the space between the date and the time, which the strict RFC 3339 check (the data-date tests') refuses", () => {
    for (const value of ["2016-12-31T23:59:60Z", "2024-01-01 00:00:00Z"]) {
      assert.equal(isRfc3339DateTime(value), false, `the strict check refuses ${value}`);
      assert.equal(isHarnessDateTime(value), true, `the harness takes ${value}`);
    }
  });
});

describe("schemaProblems takes the date-times the platform harness takes, in kpVersion.generatedAt and in observedAt", () => {
  const members = ["generatedAt", "observedAt"] as const;

  it("a leap second, a space between the date and the time and lower-case t and z report nothing, and assertAnswer lets the answer through", async () => {
    const good = await goodAnswer();
    for (const member of members) {
      for (const value of ["2016-12-31T23:59:60Z", "2024-01-01 00:00:00Z", "2026-12-05t10:00:00z"]) {
        const { body } = withDateTime(good.body, member, value);
        assert.deepEqual(schemaProblems(body, good.request), [], `${member} ${value}`);
        assertAnswer(withBody(good, body));
      }
    }
  });

  it("for every value of the table, the check reports nothing exactly when the harness takes it, and otherwise the one member, by name", async () => {
    const good = await goodAnswer();
    for (const member of members) {
      for (const [value, takes] of DATE_TIME_SAMPLES) {
        const { body } = withDateTime(good.body, member, value);
        const problems = schemaProblems(body, good.request);
        const label = `${member} ${JSON.stringify(value)}`;
        if (takes) assert.deepEqual(problems, [], label);
        else {
          assert.equal(problems.length, 1, `${label}: ${JSON.stringify(problems)}`);
          assert.ok(problems[0]?.includes(`${member} is not an RFC 3339 date-time`), `${label}: ${problems[0]}`);
          assert.throws(() => assertAnswer(withBody(good, body)), /the answer breaks the response schema/, label);
        }
      }
    }
  });
});
