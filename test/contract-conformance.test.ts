// Opt-in: runs what this adapter answers through the Intelligence Adapter Contract v1 conformance harness of the
// platform repository. It captures a gzip request and response per case from the real server over the in-memory
// Episteme, through the one knowledge call POST /intelligence/v1/knowledge with no operation member in either body
// (contract section 3, Call), writes them as harness fixtures (valid/resolve-request-<case>.json and
// valid/resolve-response-<case>.json, with an empty invalid/), runs the harness CLI on them and requires every captured
// fixture to pass.
//
// Issues 14 and 22 add the context path: requests that carry the intent's `context`, with or without `scope`, for the one
// named pair, a scope pair beside a context pair that is another pair (`entity-limit`, with no `ref`), the refusals of a
// pair or entity that is not looked up, `not-found`, `unavailable` and `truncated`. Every name in a capture is fictional,
// and the captures are written only to a temporary folder.
//
// Set IM_INTENT_DIR to the platform checkout's baseline/intent folder to run it; scripts/check-contract.sh does that.
// conformance-harness.ts writes the fixtures, runs the harness and reads its JSON report (the CLI exits 1 by design with
// an empty invalid/), judging the captured valid/ fixtures only. The answers of the failure-injection scenarios, which this
// file does not capture, go through the same harness in context-failure-injection.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { upstream } from "../src/errors.ts";
import { DEFAULT_GRAPH, FakeApi, IN_SERVICE, longIdSite, lpeSite, spe, speSite, thing, unplacedSite } from "./helpers.ts";
import {
  locationEntity,
  pairEntity,
  postResolve,
  type RequestOptions,
  resolveRequest,
  resolveRequestFor,
  startAdapter,
} from "./contract-helpers.ts";
import { assertPassesHarness, type Capture, HARNESS_SKIP } from "./conformance-harness.ts";
import { type ContextRequestBody, contextOnly, contextRequest, pairsContext } from "./context-helpers.ts";

const MAX_BODY_BYTES = 4_194_304; // the II MS default size cap (4 MiB), counted after decoding (contract section 8)

interface Case {
  name: string;
  api: FakeApi;
  /** The request's requestId and correlationId; `req-<name>` and `corr-<name>` when absent. */
  requestId?: string;
  /** The two boxes of the one device-pair entity; give `entities` or `request` instead for any other request. */
  boxes?: string[];
  /** A request of the context path (issue 14): built from the identity and limits the case gives. */
  request?: (options: RequestOptions) => ContextRequestBody;
  /** The request's scope.entities, in order, when the request is not one device pair (issue 11). */
  entities?: Array<Record<string, unknown>>;
  maxCandidates?: number;
  /** The adapter's decoded size cap for this case; the captured body must be within it. */
  maxResponseBytes?: number;
  /** The status the captured answer must have. */
  expectStatus?: string;
  /** The one issue code the captured `unavailable` answer must carry (issue 24). */
  expectIssue?: string;
  /** The adapter's time budget for this case, in ms; a case whose Episteme is held (`api.holding`) runs past it. */
  budgetMs?: number;
}

function cases(): Case[] {
  const unavailable = speSite().api;
  unavailable.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
  // issue 24: every try of an Episteme call failed with an outage cause (the client's UPSTREAM_UNAVAILABLE), and a build the
  // caller waits on past its budget; the harness takes any issue code, so this proves the shape of the two new answers only
  const failed = speSite().api;
  failed.failWith(upstream("UPSTREAM_UNAVAILABLE", "Episteme answered HTTP 503."));
  const resolving = speSite().api;
  resolving.holding = true;
  const differentSites = speSite().api;
  const far = spe("sha256:f201", "S5SA-SPE-201", IN_SERVICE);
  differentSites.addDevice(far);
  differentSites.link(far, "NodeCode", [thing("sha256:0c02", "NodeCode", "S5SA")]);
  return [
    { name: "spe-pair", api: speSite().api, boxes: ["S3NR-SPE-201", "S3NR-SPE-202"] },
    { name: "asr-pair", api: lpeSite().api, boxes: ["S1SO-E-701", "S1SO-E-702"] },
    { name: "truncated", api: lpeSite().api, boxes: ["S1SO-E-701", "S1SO-E-702"], maxCandidates: 5 },
    { name: "not-found", api: speSite().api, boxes: ["S3NR-SPE-201", "S3NR-SPE-299"] },
    { name: "unavailable", api: unavailable, boxes: ["S3NR-SPE-201", "S3NR-SPE-202"], expectStatus: "unavailable", expectIssue: "kp-unavailable" },
    { name: "kp-failed", api: failed, boxes: ["S3NR-SPE-201", "S3NR-SPE-202"], expectStatus: "unavailable", expectIssue: "kp-failed" },
    { name: "still-resolving", api: resolving, boxes: ["S3NR-SPE-201", "S3NR-SPE-202"], expectStatus: "unavailable", expectIssue: "still-resolving", budgetMs: 100 },
    { name: "different-sites", api: differentSites, boxes: ["S3NR-SPE-201", "S5SA-SPE-201"] },
  ];
}

/** The partial answers of round 2: cut to the decoded size cap (CR-004), and with links that cannot be placed (CR-005). */
function partialCases(): Case[] {
  const unplaced = unplacedSite("SPE", "no-device-name");
  return [
    { name: "size-capped", api: lpeSite().api, boxes: ["S1SO-E-701", "S1SO-E-702"], maxResponseBytes: 4_500, expectStatus: "partial" },
    { name: "unplaced-links", api: unplaced.api, boxes: unplaced.boxes, expectStatus: "partial" },
  ];
}

/** The partial answers of round 4: a service name and a port id over the schema's 256-character resourceId limit. */
function longIdCases(): Case[] {
  return (["ASR_9010", "SPE"] as const).map((kind) => {
    const site = longIdSite(kind, { serviceName: 300, portId: 300 });
    return { name: `id-too-long-${kind.toLowerCase().replace("_", "")}`, api: site.api, boxes: site.boxes, expectStatus: "partial" };
  });
}

/**
 * Round 7, CR-011: the SPE pair with every reply dated by one data date. Two dates are not on the calendar, as a bare
 * date and in a date-time; they carry no expected status, so the harness judges whatever the adapter emits and an
 * invalid observedAt fails it. Two are real: a leap day, and a date-time with an offset. Round 8: a date-time with a
 * long fraction, which the harness refuses as given (it reads the seconds as 60), so its observedAt must be cut.
 * Round 9, CR-012: a date-time of exactly 64 characters, the longest data date the adapter accepts, whose whole value
 * is kpVersion.version.
 */
function dataDateCases(): Case[] {
  const datedSpe = (dataAsOf: string): FakeApi => {
    const { api } = speSite();
    api.reload({ ...DEFAULT_GRAPH, dataAsOf });
    return api;
  };
  const boxes = ["S3NR-SPE-201", "S3NR-SPE-202"];
  const date64 = `2026-12-05T12:34:59.${"9".repeat(43)}Z`;
  assert.equal(date64.length, 64, "the 64-character data date is exactly 64 characters");
  return [
    { name: "impossible-data-date", api: datedSpe("2026-02-30"), boxes },
    { name: "impossible-data-date-time", api: datedSpe("2026-04-31T10:00:00+10:00"), boxes },
    { name: "leap-day-data-date", api: datedSpe("2028-02-29"), boxes, expectStatus: "ok" },
    { name: "offset-data-date-time", api: datedSpe("2026-12-05T10:00:00+10:00"), boxes, expectStatus: "ok" },
    { name: "long-fraction-data-date-time", api: datedSpe("2026-12-05T12:34:59.999999999999999999Z"), boxes, expectStatus: "ok" },
    { name: "data-date-64-characters", api: datedSpe(date64), boxes, expectStatus: "ok" },
  ];
}

/**
 * Issue 11: requests with several entities, and entities this adapter does not ground. Each answer holds one result per
 * request entity, in request order, with a domain issue code for each entity that is not admitted; the platform
 * harness checks every answer against the response schema, and the statuses are the adapter's own (the most severe
 * outcome).
 */
function entityCases(): Case[] {
  const spe201 = "S3NR-SPE-201";
  const pair = [spe201, "S3NR-SPE-202"];
  const both = new FakeApi();
  speSite(both);
  lpeSite(both);
  const unavailable = speSite().api;
  unavailable.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
  return [
    { name: "entities-pair-and-location", api: speSite().api, entities: [pairEntity("s1", pair), locationEntity("e2")], expectStatus: "needs-enrichment" },
    {
      name: "entities-every-reason-not-admitted",
      api: speSite().api,
      entities: [
        locationEntity("e1"),
        pairEntity("s2", [...pair, "S3NR-SPE-203"]),
        pairEntity("s3", [spe201, "S3NR SPE 202"]),
        pairEntity("s3", pair),
        { ref: "s4", kind: "device-pair", role: "migration-source", term: spe201 },
      ],
      expectStatus: "needs-enrichment",
    },
    {
      name: "entities-second-pair-over-the-limit",
      api: both,
      entities: [pairEntity("s1", pair), pairEntity("s2", ["S1SO-E-701", "S1SO-E-702"])],
      expectStatus: "needs-enrichment",
    },
    {
      name: "entities-not-found-and-location",
      api: speSite().api,
      entities: [pairEntity("s1", [spe201, "S3NR-SPE-299"]), locationEntity("e2")],
      expectStatus: "not-found",
    },
    {
      name: "entities-partial-pair-and-location",
      api: lpeSite().api,
      entities: [pairEntity("s1", ["S1SO-E-701", "S1SO-E-702"]), locationEntity("e2")],
      maxCandidates: 5,
      expectStatus: "needs-enrichment",
    },
    { name: "entities-unavailable-and-location", api: unavailable, entities: [pairEntity("s1", pair), locationEntity("e2")], expectStatus: "unavailable" },
  ];
}

/**
 * Review finding CR-001: text of the request schema's 1 to 256 characters is counted in Unicode characters, not UTF-16
 * units, so 129 and 256 emoji (258 and 512 units) are valid refs and ids. The harness checks the request and the echo
 * against the schemas, which count characters.
 */
function codePointCases(): Case[] {
  const emoji = (count: number) => "\u{1F600}".repeat(count);
  const pair = ["S3NR-SPE-201", "S3NR-SPE-202"];
  return [
    {
      name: "code-points-one-pair",
      api: speSite().api,
      requestId: emoji(256),
      entities: [pairEntity(emoji(256), pair)],
      expectStatus: "ok",
    },
    {
      name: "code-points-entities",
      api: speSite().api,
      requestId: emoji(129),
      entities: [pairEntity(emoji(129), pair), locationEntity(emoji(256)), pairEntity("s3", [pair[0] ?? "", emoji(129)])],
      expectStatus: "needs-enrichment",
    },
  ];
}

/**
 * Issues 14 and 22: requests that carry the intent's `context`. The adapter reads `constraints.boxPairs`, one pair under its
 * name, and ignores every other member, so the whole `context` of a binding with `acceptsContext` can be sent. Each answer is judged by the platform
 * harness against the response schema and its rules: with no scope entity `entities` is empty and an issue about a pair
 * that no scope entity names has no `ref`.
 */
function contextCases(): Case[] {
  const spePair = ["S3NR-SPE-201", "S3NR-SPE-202"];
  const asrPair = ["S1SO-E-701", "S1SO-E-702"];
  const both = (): FakeApi => {
    const api = new FakeApi();
    speSite(api);
    lpeSite(api);
    return api;
  };
  const unavailable = speSite().api;
  unavailable.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
  const wholeContext = {
    constraints: { boxPairs: { "pair-1": spePair }, maintenanceWindow: "weekend" },
    targets: { boxKind: "ASR 9903", sameSite: true },
    preferences: { minimiseOutage: true, notes: "Fictional preferences that the adapter must ignore." },
  };
  return [
    { name: "context-one-pair-spe", api: speSite().api, request: (o) => contextOnly([spePair], o), expectStatus: "ok" },
    { name: "context-one-pair-asr", api: lpeSite().api, request: (o) => contextOnly([asrPair], o), expectStatus: "ok" },
    { name: "context-targets-and-preferences-ignored", api: speSite().api, request: (o) => contextRequest(wholeContext, o), expectStatus: "ok" },
    {
      name: "context-and-scope-name-the-pair",
      api: speSite().api,
      request: (o) => contextRequest(pairsContext(spePair), { ...o, entities: [pairEntity("s1", spePair)] }),
      expectStatus: "ok",
    },
    {
      // scope SPE, and the context names ASR: the scope entity is resolved, the context's pair is entity-limit with no ref
      name: "context-entity-limit-with-scope",
      api: both(),
      request: (o) => contextRequest(pairsContext(asrPair), { ...o, entities: [pairEntity("s1", spePair)] }),
      expectStatus: "needs-enrichment",
    },
    {
      name: "context-refusal-invalid-name",
      api: speSite().api,
      request: (o) => contextOnly([[spePair[0], "S3NR SPE 202"]], o),
      expectStatus: "needs-enrichment",
    },
    {
      name: "context-refusal-scope-term",
      api: speSite().api,
      request: (o) => contextRequest(pairsContext(spePair), { ...o, entities: [locationEntity("e1")] }),
      expectStatus: "needs-enrichment",
    },
    { name: "context-not-found", api: speSite().api, request: (o) => contextOnly([[spePair[0], "S3NR-SPE-299"]], o), expectStatus: "not-found" },
    { name: "context-unavailable", api: unavailable, request: (o) => contextOnly([spePair], o), expectStatus: "unavailable" },
    { name: "context-truncated", api: lpeSite().api, request: (o) => contextOnly([asrPair], { ...o, maxCandidates: 5 }), expectStatus: "partial" },
  ];
}

/** Captures one case over gzip: its request and the decoded answer. */
async function capture(c: Case): Promise<Capture> {
  const options = {
    requestId: c.requestId ?? `req-${c.name}`,
    correlationId: c.requestId ?? `corr-${c.name}`,
    ...(c.maxCandidates === undefined ? {} : { maxCandidates: c.maxCandidates }),
  };
  const request: ContextRequestBody =
    c.request !== undefined
      ? c.request(options)
      : c.entities === undefined
        ? resolveRequest(c.boxes ?? [], options)
        : resolveRequestFor(c.entities, options);
  assert.equal(Object.hasOwn(request, "operation"), false, `${c.name}: the captured request names no operation`);
  const s = await startAdapter({ api: c.api, maxResponseBytes: c.maxResponseBytes, budgetMs: c.budgetMs, buildLifetimeMs: c.budgetMs === undefined ? undefined : 1_000 });
  try {
    const reply = await postResolve(s.base, request, { acceptGzip: true });
    assert.equal(reply.status, 200, `${c.name}: expected HTTP 200, got ${reply.status}: ${reply.text.slice(0, 160)}`);
    assert.equal(reply.headers["content-encoding"], "gzip", `${c.name}: the answer is gzip-compressed`);
    if (c.expectStatus !== undefined) {
      assert.equal((JSON.parse(reply.text) as { status?: unknown }).status, c.expectStatus, `${c.name}: status`);
    }
    if (c.expectIssue !== undefined) {
      const { issues } = JSON.parse(reply.text) as { issues?: Array<{ code?: unknown }> };
      assert.deepEqual((issues ?? []).map((issue) => issue.code), [c.expectIssue], `${c.name}: the one issue code`);
    }
    const cap = c.maxResponseBytes ?? MAX_BODY_BYTES;
    assert.ok(Buffer.byteLength(reply.text) <= cap, `${c.name}: the decoded body is ${Buffer.byteLength(reply.text)} bytes, over ${cap}`);
    return { name: c.name, request, response: reply.text };
  } finally {
    c.api.holding = false;
    c.api.release(); // a held build ends: nothing waits on Episteme after the capture
    await s.close();
  }
}

/** Captures every case, runs the harness CLI on the fixtures and requires every captured fixture to pass. */
async function checkCases(list: Case[]): Promise<void> {
  const captures: Capture[] = [];
  for (const c of list) captures.push(await capture(c));
  await assertPassesHarness(captures);
}

describe(
  "contract conformance (platform harness, contract v1)",
  { skip: HARNESS_SKIP },
  () => {
    it("every captured request and response passes the harness", async () => {
      await checkCases(cases());
    });

    it("the partial answers of round 2 (size-capped, unplaced links) pass the harness", async () => {
      await checkCases(partialCases());
    });

    it("the partial answers of round 4 (over-long ids left out) pass the harness", async () => {
      await checkCases(longIdCases());
    });

    it("issue 11: the answers to several entities and to entities that are not admitted pass the harness", async () => {
      await checkCases(entityCases());
    });

    it("review finding CR-001: refs, ids and identity fields counted in characters, not UTF-16 units, pass the harness", async () => {
      await checkCases(codePointCases());
    });

    it("issue 14: the answers to a request that carries a context (one named pair, entity-limit beside a scope pair, refusals, not-found, unavailable, truncated) pass the harness", async () => {
      await checkCases(contextCases());
    });

    it("rounds 7 to 9, CR-011 and CR-012: an impossible data date never yields an invalid date-time, and real data dates, a long fraction and a 64-character date included, pass the harness", async () => {
      await checkCases(dataDateCases());
    });
  },
);
