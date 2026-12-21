// Review finding CR-001 (issue 11): the request schema's maxLength of 256 counts Unicode characters (code points), not
// UTF-16 code units. Every request field that is `text` in the schema ($defs/text: 1 to 256 characters) is accepted
// up to 256 characters and refused at 257, whichever characters they are. A string of supplementary characters such as
// emoji takes two UTF-16 units each, so 129 emoji are 258 units and still under the limit, and 256 emoji are 512 units
// and exactly at it. The fields that use `text` are the six identity fields (requestId, correlationId, specKey,
// intentSpecification.id, intentId, intentVersion) and, of each entity, ref, term, id and each member's id. Fields
// that use `name` (kind, role, purpose, knowledgeRequired) and the version are ASCII by pattern, so their limits are
// the same in either count. A request that fits the schema is never a 400; one that does not is.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertProblem,
  echoOf,
  locationEntity,
  okBody,
  pairEntity,
  postResolve,
  type Reply,
  type ResolveRequestBody,
  resolveRequest,
  resolveRequestFor,
  startAdapter,
} from "./contract-helpers.ts";
import { type FakeApi, speSite } from "./helpers.ts";

const NOW = new Date("2026-12-10T00:00:00.000Z");
const SPE = ["S3NR-SPE-201", "S3NR-SPE-202"] as const;

/** `count` copies of one supplementary character: two UTF-16 units and one code point each. */
const emoji = (count: number): string => "\u{1F600}".repeat(count);
const codePoints = (value: string): number => [...value].length;

/** Under the limit in characters but over 256 in UTF-16 units (258), and exactly at the limit (512 units). */
const ACCEPTED: Array<[string, string]> = [
  ["129 emoji (129 characters, 258 UTF-16 units)", emoji(129)],
  ["255 letters and one emoji (256 characters, 257 UTF-16 units)", `${"a".repeat(255)}${emoji(1)}`],
  ["256 emoji (256 characters, 512 UTF-16 units)", emoji(256)],
];
/** One character over the schema's limit, whichever the characters. */
const REFUSED: Array<[string, string]> = [
  ["257 emoji (257 characters, 514 UTF-16 units)", emoji(257)],
  ["257 letters", "a".repeat(257)],
  ["256 letters and one emoji (257 characters)", `${"a".repeat(256)}${emoji(1)}`],
];

async function post(request: unknown): Promise<{ api: FakeApi; reply: Reply }> {
  const { api } = speSite();
  const s = await startAdapter({ api, now: () => NOW });
  try {
    return { api, reply: await postResolve(s.base, request) };
  } finally {
    await s.close();
  }
}

/** The six identity fields that are `text` in the schema, each as a way to set it on a valid request. */
const IDENTITY_FIELDS: Array<[string, (request: ResolveRequestBody, value: string) => ResolveRequestBody]> = [
  ["requestId", (request, value) => ({ ...request, requestId: value })],
  ["correlationId", (request, value) => ({ ...request, correlationId: value })],
  ["specKey", (request, value) => ({ ...request, specKey: value })],
  ["intentSpecification.id", (request, value) => ({ ...request, intentSpecification: { ...request.intentSpecification, id: value } })],
  ["intentId", (request, value) => ({ ...request, intentId: value })],
  ["intentVersion", (request, value) => ({ ...request, intentVersion: value })],
];

describe("the test strings are what they claim", () => {
  it("129 emoji are 258 UTF-16 units but 129 characters; 256 emoji are 512 units and 256 characters", () => {
    assert.equal(emoji(129).length, 258);
    assert.equal(codePoints(emoji(129)), 129);
    assert.equal(emoji(256).length, 512);
    assert.equal(codePoints(emoji(256)), 256);
    for (const [, value] of ACCEPTED) assert.ok(codePoints(value) <= 256);
    for (const [, value] of REFUSED) assert.equal(codePoints(value), 257);
  });
});

describe("text of up to 256 characters is accepted, counted in code points", () => {
  describe("an entity ref", () => {
    for (const [what, ref] of ACCEPTED) {
      it(`${what}: a grounded pair is answered ok and the ref is echoed in entities[]`, async () => {
        const request = resolveRequestFor([pairEntity(ref, SPE)]);
        const { api, reply } = await post(request);
        const body = okBody(reply);
        assert.equal(body.status, "ok");
        assert.deepEqual(
          (body.entities ?? []).map((entity) => entity.ref),
          [ref],
        );
        assert.ok(api.calls.length > 0, "the pair is looked up");
      });

      it(`${what}: a refused entity has its result, its issue and its hint carry that ref`, async () => {
        const { api, reply } = await post(resolveRequestFor([locationEntity(ref)]));
        const body = okBody(reply);
        assert.equal(body.status, "needs-enrichment");
        assert.deepEqual(body.entities, [{ ref, resolution: "needs-enrichment" }]);
        assert.deepEqual(
          (body.issues ?? []).map((issue) => [issue.code, issue.ref]),
          [["unsupported-entity", ref]],
        );
        assert.deepEqual(
          (body.unresolved ?? []).map((item) => item.ref),
          [ref],
        );
        assert.deepEqual(api.calls, []);
      });
    }

    it("a grounded pair and a refused entity, each with a long ref of its own: both echoed, in order", async () => {
      const pairRef = emoji(129);
      const locationRef = emoji(256);
      const { reply } = await post(resolveRequestFor([pairEntity(pairRef, SPE), locationEntity(locationRef)]));
      const body = okBody(reply);
      assert.equal(body.status, "needs-enrichment");
      assert.deepEqual(
        (body.entities ?? []).map((entity) => [entity.ref, entity.resolution]),
        [
          [pairRef, "resolved"],
          [locationRef, "needs-enrichment"],
        ],
      );
      assert.deepEqual(
        (body.issues ?? []).map((issue) => [issue.code, issue.ref]),
        [["unsupported-entity", locationRef]],
      );
      assert.deepEqual(
        (body.unresolved ?? []).map((item) => item.ref),
        [locationRef],
      );
    });

    it("a repeated long ref: the later entity is duplicate-ref, and its issue and hint carry the ref", async () => {
      const ref = emoji(256);
      const { reply } = await post(resolveRequestFor([locationEntity(ref), pairEntity(ref, SPE)]));
      const body = okBody(reply);
      assert.deepEqual(
        (body.issues ?? []).map((issue) => `${issue.code}:${issue.ref}`).sort(),
        [`duplicate-ref:${ref}`, `unsupported-entity:${ref}`],
      );
      assert.deepEqual(
        (body.unresolved ?? []).map((item) => item.ref),
        [ref, ref],
      );
    });
  });

  describe("a member id", () => {
    for (const [what, id] of ACCEPTED) {
      it(`${what}: the pair is not a 400 but needs-enrichment with invalid-box-id, and is never looked up`, async () => {
        const { api, reply } = await post(resolveRequestFor([pairEntity("s1", [SPE[0], id])]));
        const body = okBody(reply);
        assert.equal(body.status, "needs-enrichment");
        assert.deepEqual(
          (body.issues ?? []).map((issue) => [issue.code, issue.ref]),
          [["invalid-box-id", "s1"]],
        );
        assert.deepEqual(api.calls, []);
      });
    }
  });

  describe("a term or an id of an entity", () => {
    for (const [what, value] of ACCEPTED) {
      it(`${what} as the term of a location: unsupported-entity, not a 400`, async () => {
        const { reply } = await post(resolveRequestFor([locationEntity("e1", value)]));
        const body = okBody(reply);
        assert.deepEqual(
          (body.issues ?? []).map((issue) => issue.code),
          ["unsupported-entity"],
        );
      });

      it(`${what} as the id of a device-pair: unsupported-entity, not a 400`, async () => {
        const { reply } = await post(resolveRequestFor([{ ref: "e1", kind: "device-pair", role: "migration-source", id: value }]));
        const body = okBody(reply);
        assert.deepEqual(
          (body.issues ?? []).map((issue) => issue.code),
          ["unsupported-entity"],
        );
      });
    }
  });

  describe("an identity field (text in the schema, so 1 to 256 characters): accepted and echoed exactly", () => {
    for (const [field, setField] of IDENTITY_FIELDS) {
      for (const [what, value] of ACCEPTED) {
        it(`${field} of ${what}`, async () => {
          const request = setField(resolveRequest(SPE), value);
          const { reply } = await post(request);
          const body = okBody(reply);
          assert.equal(body.status, "ok");
          assert.deepEqual(echoOf(body), echoOf(request));
        });
      }
    }
  });
});

describe("text of 257 characters is a schema failure, 400, and Episteme is never called", () => {
  const rejected = async (request: unknown): Promise<void> => {
    const { api, reply } = await post(request);
    assertProblem(reply, 400);
    assert.equal(api.calls.length, 0, "a rejected request must not reach Episteme");
  };

  for (const [what, value] of REFUSED) {
    it(`an entity ref of ${what}`, () => rejected(resolveRequestFor([pairEntity(value, SPE)])));
    it(`a member id of ${what}`, () => rejected(resolveRequestFor([pairEntity("s1", [SPE[0], value])])));
    it(`the term of a location of ${what}`, () => rejected(resolveRequestFor([locationEntity("e1", value)])));
    it(`the id of a device-pair of ${what}`, () =>
      rejected(resolveRequestFor([{ ref: "e1", kind: "device-pair", role: "migration-source", id: value }])));
    it(`an entity ref of ${what} on a later entity, after a valid pair`, () =>
      rejected(resolveRequestFor([pairEntity("s1", SPE), locationEntity(value)])));
    for (const [field, setField] of IDENTITY_FIELDS) {
      it(`${field} of ${what}`, () => rejected(setField(resolveRequest(SPE), value)));
    }
  }
});
