// Two facts of the context path that PRD AD-43, The context path, "Entities and issues", states and no other test checks
// (issues 14 and 22). The tests describe what the adapter answers now; the PRD's sentence is the reason to keep them.
//
//   (a) The fixed text of the `invalid-box-id` issue of the context's pair names the path `context.constraints.boxPairs`,
//       gives no position (there is one pair), and quotes no box name and not the pair's name.
//   (b) An answer without knowledge lists its issues in this order: those of the scope entities, in request order; then
//       the one issue with no `ref`, which is either the refusal of the context's pair (`invalid-box-id`, or `entity-limit`
//       when a scope device pair names another pair) or the grounding outcome of a pair that no scope entity names. The
//       two exclude each other, so there is at most one such issue.
//
// The other context tests sort the issues (`issueKeys`), so they cannot see the order. Every comparison here is of the
// issues as the answer lists them, unsorted. Every test runs the real server over the in-memory Episteme of helpers.ts,
// with fictional names only.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { locationEntity, pairEntity, type ResolveResponseBody } from "./contract-helpers.ts";
import {
  ASR,
  type Asked,
  ask,
  assertAnswer,
  assertKnowledgeFree,
  contextOnly,
  contextRequest,
  MISSING,
  namedPairContext,
  type Pair,
  pairsContext,
  SPE,
  twoSites,
} from "./context-helpers.ts";
import { type FakeApi, IN_SERVICE, spe, speSite, thing } from "./helpers.ts";

/** A pair of two names that are not device names (a space), numbered so every pair differs. */
const bad = (n: number): Pair => [`bad name ${n}`, SPE[1]];
/** A pair of one box twice: valid names, refused because they differ by no more than letter case. */
const SAME_BOX: Pair = [ASR[0], ASR[0]];

const spePair = (): FakeApi => speSite().api;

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

/** The issues in the order the answer lists them, never sorted, one string each: `code|ref|id` (`-` for an absent member). */
const issuesInOrder = (body: ResolveResponseBody): string[] =>
  (body.issues ?? []).map((issue) => `${issue.code}|${issue.ref ?? "-"}|${issue.id ?? "-"}`);

/** The refusal of the context's pair that is not two device names: no ref, no id. */
const INVALID = "invalid-box-id|-|-";
/** The refusal of the context's pair when a scope device pair names another pair: no ref, no id. */
const CONTEXT_LIMIT = "entity-limit|-|-";

// ---------------------------------------------------------------------------------------------------------------
// (a) The fixed text of invalid-box-id for the context's pair
// ---------------------------------------------------------------------------------------------------------------

describe("the invalid-box-id issue of the context's pair names context.constraints.boxPairs, gives no position, and quotes no box name and not the pair's name", () => {
  /** The whole fixed text (design section 2.2): the path, no position, no name. */
  const TEXT =
    "The box pair in context.constraints.boxPairs needs two different box names, each of 3 to 64 letters, digits, dots, " +
    "dashes and underscores starting with a letter or digit, so it is not looked up.";

  /** What every one of these answers is: the scope pair built and withheld, and one refless invalid-box-id issue for the context's pair. */
  const messagesOf = (answer: Asked): Array<string | undefined> => {
    assertAnswer(answer);
    assert.equal(answer.body.status, "needs-enrichment");
    assertKnowledgeFree(answer);
    for (const issue of answer.body.issues ?? []) {
      assert.equal(issue.code, "invalid-box-id");
      assert.equal(issue.ref, undefined, "no ref: no scope entity names the context's pair");
      assert.equal(issue.id, undefined, "no id: the text quotes no name");
    }
    return (answer.body.issues ?? []).map((issue) => issue.message);
  };

  it("a bad context pair reads as this exact text, with the scope pair beside it built and withheld", async () => {
    const answer = await ask(spePair(), contextRequest(pairsContext(bad(1)), { entities: [pairEntity("s1", SPE)] }));
    assert.deepEqual(messagesOf(answer), [TEXT]);
    assert.ok(answer.api.calls.length > 0, "the scope pair was looked up: a refusal never stops its build");
  });

  it("the text depends on neither the box names nor the pair's name: other bad names under other pair names read the same, whatever is wrong with them", async () => {
    const other: Pair = ["x", "y"];
    const caseOnly: Pair = ["S3NR-SPE-209", "s3nr-spe-209"];
    for (const [pairName, pair] of [
      ["pair-1", bad(0)],
      ["another-pair-name", other],
      ["A1.b_c-D", caseOnly],
      ["abc", SAME_BOX],
    ] as const) {
      const answer = await ask(spePair(), contextRequest(namedPairContext(pairName, pair)));
      assert.deepEqual(messagesOf(answer), [TEXT], `pair ${JSON.stringify(pair)} named ${pairName}`);
      assert.deepEqual(answer.api.calls, [], "no pair is accepted, so Episteme is not called");
    }
  });

  it("the text contains none of the box names or the pair's name, and nor does any other part of the answer", async () => {
    const MARK = "QZMARK";
    const PAIR_NAME = "ZZPAIR-NAME-Q7X";
    // a bad character in one name; the same box twice with one name's letter case changed; a pair name a reader could try to quote
    const marked: Pair = [`${MARK} first box`, `${MARK}-second`];
    const markedCase: Pair = [`${MARK}-Third`, `${MARK.toLowerCase()}-THIRD`];
    for (const pair of [marked, markedCase]) {
      const answer = await ask(spePair(), contextRequest(namedPairContext(PAIR_NAME, pair)));
      assert.deepEqual(messagesOf(answer), [TEXT]);
      assert.ok(!answer.reply.text.toLowerCase().includes(MARK.toLowerCase()), `the answer quotes a box name from the request: ${answer.reply.text}`);
      assert.ok(!answer.reply.text.toLowerCase().includes(PAIR_NAME.toLowerCase()), `the answer quotes the name of the pair: ${answer.reply.text}`);
      assert.ok(!JSON.stringify(answer.logs).toLowerCase().includes(PAIR_NAME.toLowerCase()), "a log line carries the name of the pair");
      for (const name of pair) assert.ok(!JSON.stringify(answer.body.issues).includes(name), `an issue quotes ${name}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// (b) The order of the issues of an answer without knowledge
// ---------------------------------------------------------------------------------------------------------------

describe("an answer without knowledge lists its issues unsorted: scope entities in request order, then the one issue with no ref", () => {
  describe("one pair, with the refusal of the context's pair beside it", () => {
    it("a scope term, one valid scope pair and a bad context pair: the scope issue first, then the context's refusal", async () => {
      const answer = await ask(
        spePair(),
        contextRequest(pairsContext(bad(0)), { entities: [locationEntity("e9"), pairEntity("s1", SPE)] }),
      );
      assertAnswer(answer);
      assert.equal(answer.body.status, "needs-enrichment");
      assertKnowledgeFree(answer);
      assert.ok(answer.api.calls.length > 0, "the scope pair was looked up and withheld");
      assert.deepEqual(answer.body.entities?.map((e) => e.ref), ["e9", "s1"]);
      assert.deepEqual(issuesInOrder(answer.body), ["unsupported-entity|e9|-", INVALID]);
    });

    it("scope issues in request order, the scope pair's own issue among them, then the context's refusal", async () => {
      // the pair has a grounding problem, so its issue carries the ref of the scope entity that names it and keeps that entity's place
      const answer = await ask(
        spePair(),
        contextRequest(pairsContext(bad(0)), {
          entities: [locationEntity("e9"), pairEntity("s1", [SPE[0], MISSING]), locationEntity("e2")],
        }),
      );
      assertAnswer(answer);
      assert.equal(answer.body.status, "not-found");
      assert.deepEqual(answer.body.entities?.map((e) => e.ref), ["e9", "s1", "e2"]);
      assert.deepEqual(issuesInOrder(answer.body), ["unsupported-entity|e9|-", `box-not-found|s1|${MISSING}`, "unsupported-entity|e2|-", INVALID]);
    });
  });

  describe("the context's entity-limit comes after the scope issues", () => {
    it("with the scope pair ok: the scope terms' issues in request order, the scope pair none, then the context's entity-limit", async () => {
      // the scope pair sits between two terms whose refs are in reverse alphabetical order, so a sort by ref would show
      const answer = await ask(
        twoSites(),
        contextRequest(pairsContext(ASR), { entities: [locationEntity("e9"), pairEntity("s1", SPE), locationEntity("e2")] }),
      );
      assertAnswer(answer);
      assert.equal(answer.body.status, "needs-enrichment");
      assertKnowledgeFree(answer);
      assert.deepEqual(answer.body.entities?.map((e) => e.ref), ["e9", "s1", "e2"]);
      assert.equal(answer.body.entities?.find((e) => e.ref === "s1")?.resolution, "resolved");
      assert.deepEqual(issuesInOrder(answer.body), ["unsupported-entity|e9|-", "unsupported-entity|e2|-", CONTEXT_LIMIT]);
      assert.equal(answer.api.countCalls(`device:${ASR[0]}`) + answer.api.countCalls(`device:${ASR[1]}`), 0, "the context's pair is never looked up");
    });

    it("with the scope pair not-found: its issue keeps its place among the scope issues, and the context's entity-limit is last", async () => {
      const answer = await ask(
        twoSites(),
        contextRequest(pairsContext(ASR), {
          entities: [locationEntity("e9"), pairEntity("s1", [SPE[0], MISSING]), locationEntity("e2")],
        }),
      );
      assertAnswer(answer);
      assert.equal(answer.body.status, "not-found");
      assert.deepEqual(answer.body.entities?.map((e) => e.ref), ["e9", "s1", "e2"]);
      assert.deepEqual(issuesInOrder(answer.body), ["unsupported-entity|e9|-", `box-not-found|s1|${MISSING}`, "unsupported-entity|e2|-", CONTEXT_LIMIT]);
    });
  });

  describe("the issue about a pair that no scope entity names comes after the scope issues, and is the only issue with no ref", () => {
    const OUTCOMES: Array<[string, () => FakeApi, Pair, string, string]> = [
      ["not-found: Episteme holds no such box", spePair, [SPE[0], MISSING], "not-found", `box-not-found|-|${MISSING}`],
      ["needs-enrichment: the boxes are at different sites", farSite, [SPE[0], "S5SA-SPE-201"], "needs-enrichment", "different-sites|-|-"],
      ["needs-enrichment: a box of a kind the adapter does not take", kindSite, [SPE[0], "S3NR-AST-310"], "needs-enrichment", "unsupported-box-kind|-|S3NR-AST-310"],
    ];
    for (const [what, site, pair, status, issue] of OUTCOMES) {
      it(`${what}: with no scope entity, its issue is the only one, with no ref and no hint`, async () => {
        const answer = await ask(site(), contextOnly([pair]));
        assertAnswer(answer);
        assert.equal(answer.body.status, status);
        assert.deepEqual(answer.body.entities, []);
        assert.equal(Object.hasOwn(answer.body, "unresolved"), false, "no ref, so no hint");
        assertKnowledgeFree(answer);
        assert.deepEqual(issuesInOrder(answer.body), [issue]);
      });

      it(`${what}, beside refused scope terms: the terms' issues in request order, then the pair's`, async () => {
        // the refs are in reverse alphabetical order, so a sort by ref would show
        const answer = await ask(site(), contextRequest(pairsContext(pair), { entities: [locationEntity("e9"), locationEntity("e1")] }));
        assertAnswer(answer);
        assert.equal(answer.body.status, status);
        assert.deepEqual(answer.body.entities?.map((e) => e.ref), ["e9", "e1"]);
        assert.deepEqual(issuesInOrder(answer.body), ["unsupported-entity|e9|-", "unsupported-entity|e1|-", issue]);
      });
    }
  });
});
