// Characterisation of today's one-pair answers (issue 11). Answering several entities must not change what a request
// with one device-pair gets: for each scenario of one-pair-answers.ts (an ASR 9010 pair cached-ok, an SPE pair
// fresh-required, a pair with a missing box, an unsupported box kind, and more) the decoded body is compared byte for
// byte, and the X-Cache header exactly, with the answer recorded from the adapter before the change (clock pinned).
// These tests pass before the change and must pass after it. A body that differs is a regression, not a fixture to
// re-record.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import { okBody, postResolve, resolveRequest, startAdapter } from "./contract-helpers.ts";
import { speSite } from "./helpers.ts";
import { NOW, record, type Recorded, scenarios } from "./one-pair-answers.ts";

const FIXTURES = new URL("./fixtures/one-pair/", import.meta.url);

interface Fixture {
  xCache: string | null;
  body: unknown;
}

const fixture = (name: string): Fixture => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8")) as Fixture;

/** Where two texts first differ, so a failure names the place instead of printing two long bodies. */
function firstDifference(actual: string, expected: string): string {
  let at = 0;
  while (at < actual.length && at < expected.length && actual[at] === expected[at]) at++;
  const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 60), at + 60));
  return `first difference at character ${at} (actual ${actual.length} characters, recorded ${expected.length}): actual ${around(actual)}, recorded ${around(expected)}`;
}

describe("one-pair answers are unchanged (characterisation, clock pinned)", () => {
  it("has a recorded answer for every scenario step, and none left over", () => {
    const steps = scenarios().flatMap((s) => s.steps.map((step) => step.name));
    assert.deepEqual(
      readdirSync(FIXTURES).sort(),
      steps.map((name) => `${name}.json`).sort(),
    );
    assert.equal(new Set(steps).size, steps.length, "every step has its own name");
  });

  for (const scenario of scenarios()) {
    describe(scenario.name, () => {
      let recorded: Recorded[] = [];
      before(async () => {
        recorded = await record(scenario);
      });

      for (const step of scenario.steps) {
        it(`${step.name}: the decoded body is byte for byte the recorded one`, () => {
          const answer = recorded.find((r) => r.name === step.name);
          assert.ok(answer, `${step.name} was not answered`);
          const expected = JSON.stringify(fixture(step.name).body);
          assert.ok(answer.text === expected, firstDifference(answer.text, expected));
        });

        it(`${step.name}: X-Cache is the recorded one`, () => {
          const answer = recorded.find((r) => r.name === step.name);
          assert.ok(answer, `${step.name} was not answered`);
          assert.equal(answer.xCache, fixture(step.name).xCache);
        });
      }
    });
  }
});

describe("one-pair requests that name a box in the device-name form reach Episteme", () => {
  // letters, digits, dot, dash and underscore, 3 to 64 characters, starting with a letter or digit
  const FORMS: Array<[string, string]> = [
    ["3 characters", "A1b"],
    ["64 characters", `S${"a".repeat(63)}`],
    ["dot, dash and underscore inside", "S3NR.SPE-2_9"],
  ];
  for (const [what, id] of FORMS) {
    it(`a box id of ${what} is looked up: its absence is not-found, never a 400`, async (t) => {
      const { api } = speSite();
      const s = await startAdapter({ api, now: () => NOW });
      t.after(s.close);
      const body = okBody(await postResolve(s.base, resolveRequest(["S3NR-SPE-201", id])));
      assert.equal(body.status, "not-found");
      assert.ok(api.countCalls(`device:${id}`) > 0, `Episteme was asked for ${id}; calls: ${JSON.stringify(api.calls)}`);
    });
  }
});

// Review finding CR-002: a one-pair request whose answer cannot fit the adapter's size cap is answered with the fixed
// response-too-large unavailable answer, and it carries the X-Cache header of the lookup that found the knowledge: MISS
// when the pair was built for this request, HIT when it came from the cache. The knowledge is looked up and cached
// whatever the size of the answer. Recorded from the adapter before it answered several entities.
describe("a one-pair answer over the size cap is the fixed response-too-large answer, with the header of its lookup", () => {
  const SCENARIO = "response-too-large";
  let recorded: Recorded[] = [];
  before(async () => {
    const scenario = scenarios().find((s) => s.name === SCENARIO);
    assert.ok(scenario, `no scenario ${SCENARIO}`);
    assert.equal(scenario.maxResponseBytes, 1_000, "the cap is under every grounded answer of the pair");
    recorded = await record(scenario);
  });

  for (const [step, xCache] of [
    ["response-too-large-cold", "MISS"],
    ["response-too-large-warm", "HIT"],
  ] as const) {
    it(`${step}: HTTP 200, status unavailable, the one issue response-too-large, within the cap, and X-Cache ${xCache}`, () => {
      const answer = recorded.find((r) => r.name === step);
      assert.ok(answer, `${step} was not answered`);
      const body = JSON.parse(answer.text) as { status?: unknown; issues?: Array<{ code?: unknown }>; entities?: unknown; knowledge?: unknown };
      assert.equal(body.status, "unavailable");
      assert.deepEqual(
        (body.issues ?? []).map((issue) => issue.code),
        ["response-too-large"],
      );
      assert.equal(Object.hasOwn(body, "entities"), false, "the fixed answer carries no entity results");
      assert.equal(Object.hasOwn(body, "knowledge"), false, "and no knowledge");
      assert.ok(Buffer.byteLength(answer.text) <= 1_000, "the fixed answer is within the cap it reports");
      assert.equal(answer.xCache, xCache);
      assert.equal(fixture(step).xCache, xCache, "the recorded header is the old adapter's");
    });
  }
});
