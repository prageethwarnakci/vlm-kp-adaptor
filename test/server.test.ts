// HTTP behaviour of the Intelligence Adapter Contract v1 call, POST /intelligence/v1/knowledge (contract section 3,
// Call): routes, health and readiness, gzip transport, request validation (400 problem+json for what the request schema
// or the contract's own rules reject, and nothing else) and the optional bearer token. Response content is in
// contract-response.test.ts; what every schema-valid entity is answered is in contract-entities.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  assertProblem,
  identity,
  locationEntity,
  OLD_ROUTE,
  okBody,
  pairEntity,
  postResolve,
  resolveRequest,
  resolveRequestFor,
  ROUTE,
  send,
  startAdapter,
} from "./contract-helpers.ts";
import { speSite } from "./helpers.ts";

const SPE_A = "S3NR-SPE-201";
const SPE_B = "S3NR-SPE-202";
const PAIR = [SPE_A, SPE_B];

describe("routes", () => {
  it("GET /health answers 200 with a status and a message", async (t) => {
    const s = await startAdapter({ api: speSite().api });
    t.after(s.close);
    const reply = await send(s.base, "/health");
    assert.equal(reply.status, 200);
    assert.match(String(reply.headers["content-type"]), /^application\/json/);
    const body = JSON.parse(reply.text) as { status?: unknown; message?: unknown };
    assert.equal(typeof body.status, "string");
    assert.equal(typeof body.message, "string");
  });

  it("GET /ready answers 200 while ready and 503 once the adapter is shutting down", async (t) => {
    let shuttingDown = false;
    const s = await startAdapter({ api: speSite().api, isShuttingDown: () => shuttingDown });
    t.after(s.close);
    assert.equal((await send(s.base, "/ready")).status, 200);
    shuttingDown = true;
    assert.equal((await send(s.base, "/ready")).status, 503);
  });

  it("the old /v1/spe-replacement and /healthz routes are gone", async (t) => {
    const { api } = speSite();
    const s = await startAdapter({ api });
    t.after(s.close);
    assert.equal((await send(s.base, "/healthz")).status, 404);
    assert.equal((await send(s.base, "/v1/spe-replacement?old=S3NR-SPE-201&old=S3NR-SPE-202")).status, 404);
    const post = await send(s.base, "/v1/spe-replacement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ oldBoxes: PAIR }),
    });
    assert.equal(post.status, 404);
    assert.equal((await send(s.base, "/nope")).status, 404);
    assert.equal(api.calls.length, 0, "no old route reaches Episteme");
  });

  it(`POST ${ROUTE} answers a request with no operation member: 200 and ok`, async (t) => {
    const { api } = speSite();
    const s = await startAdapter({ api });
    t.after(s.close);
    const request = resolveRequest(PAIR);
    assert.equal(Object.hasOwn(request, "operation"), false, "the request names no operation");
    const reply = await send(s.base, ROUTE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    const body = okBody(reply);
    assert.equal(body.status, "ok");
    assert.ok(api.calls.length > 0, "the knowledge call reaches Episteme");
  });

  it(`the binding endpoint ${OLD_ROUTE} itself no longer answers: 404 NOT_FOUND, as any unknown route, and Episteme is never called`, async (t) => {
    const { api } = speSite();
    const s = await startAdapter({ api });
    t.after(s.close);
    const unknown = assertProblem(await send(s.base, "/nope"), 404);
    const post = (body: unknown) =>
      send(s.base, OLD_ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const [what, reply] of [
      ["POST of a request with no operation", await post(resolveRequest(PAIR))],
      ["POST of a request of the old shape (operation resolve)", await post({ ...resolveRequest(PAIR), operation: "resolve" })],
      ["GET", await send(s.base, OLD_ROUTE)],
    ] as const) {
      const problem = assertProblem(reply, 404);
      assert.equal(problem.code, unknown.code, `${what}: the unknown-route code`);
      assert.equal(problem.code, "NOT_FOUND", `${what}: NOT_FOUND`);
    }
    assert.equal(api.calls.length, 0, `${OLD_ROUTE} never reaches Episteme`);
  });

  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
    it(`${method} ${ROUTE} answers 405 with Allow: POST`, async (t) => {
      const s = await startAdapter({ api: speSite().api });
      t.after(s.close);
      const reply = await send(s.base, ROUTE, { method });
      assert.equal(reply.status, 405);
      assert.equal(reply.headers.allow, "POST");
    });
  }
});

describe("transport", () => {
  it("answers a plain JSON request with plain JSON when the caller does not accept gzip", async (t) => {
    const s = await startAdapter({ api: speSite().api });
    t.after(s.close);
    const reply = await postResolve(s.base, resolveRequest(PAIR));
    const body = okBody(reply);
    assert.ok(
      reply.headers["content-encoding"] === undefined || reply.headers["content-encoding"] === "identity",
      `no gzip without Accept-Encoding: gzip, got ${String(reply.headers["content-encoding"])}`,
    );
    assert.equal(body.status, "ok");
  });

  it("answers with compact JSON, gzip-compressed, when the caller sends Accept-Encoding: gzip", async (t) => {
    const s = await startAdapter({ api: speSite().api });
    t.after(s.close);
    const reply = await postResolve(s.base, resolveRequest(PAIR), { acceptGzip: true });
    assert.equal(reply.status, 200, `expected 200, got ${reply.status}`);
    assert.equal(reply.headers["content-encoding"], "gzip");
    const text = gunzipSync(reply.raw).toString("utf8");
    const parsed = JSON.parse(text) as { status?: unknown };
    assert.equal(text, JSON.stringify(parsed), "the body is compact JSON");
    assert.equal(parsed.status, "ok");
  });

  it("accepts a gzip-compressed request body (Content-Encoding: gzip)", async (t) => {
    const s = await startAdapter({ api: speSite().api });
    t.after(s.close);
    const body = okBody(await postResolve(s.base, resolveRequest(PAIR), { gzip: true, acceptGzip: true }));
    assert.equal(body.status, "ok");
    assert.equal(body.requestId, "req-vlm-001");
  });
});

const json = (value: unknown) => ({ body: JSON.stringify(value), headers: { "content-type": "application/json" } });
const withEntity = (entity: Record<string, unknown>) => ({ ...resolveRequest(PAIR), scope: { entities: [entity] } });
const pairOf = (members: string[]) => resolveRequest(members);
const PAIR_ENTITY = pairEntity("s1", PAIR);

describe("request validation: 400 problem+json for what the schema or the contract rejects, and Episteme is never called", () => {
  const cases: Array<[string, { body: string; headers: Record<string, string> }]> = [
    ["a body that is not JSON", { body: "{not json", headers: { "content-type": "application/json" } }],
    [
      "Content-Encoding: gzip on a body that is not gzip",
      { body: JSON.stringify(resolveRequest(PAIR)), headers: { "content-type": "application/json", "content-encoding": "gzip" } },
    ],
    [
      "a major that differs from the number before the first dot of the version (contract section 3)",
      json({ ...resolveRequest(PAIR), intentSpecification: { id: "ispec-boxmig-001", version: "2.1", major: 1 } }),
    ],
    [
      "a missing identity field (requestId)",
      json(Object.fromEntries(Object.entries(resolveRequest(PAIR)).filter(([key]) => key !== "requestId"))),
    ],
    // schema failures of an entity (resolve-request schema, scope.entities and entity)
    ["an empty members array", json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", members: [] }))],
    [
      "a member that is not an object",
      json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", members: ["S3NR-SPE-201", { id: "S3NR-SPE-202" }] })),
    ],
    ["a member with no id", json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", members: [{ id: SPE_A }, {}] }))],
    [
      "a member id that is not text",
      json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", members: [{ id: SPE_A }, { id: 202 }] })),
    ],
    [
      "an empty member id",
      json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", members: [{ id: SPE_A }, { id: "" }] })),
    ],
    [
      "a member id of 257 characters, over the schema's 256",
      json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", members: [{ id: SPE_A }, { id: "a".repeat(257) }] })),
    ],
    ["term together with id", json(withEntity({ ref: "e1", kind: "location", role: "service-location", term: "Northcote", id: "NCOE" }))],
    [
      "term together with members (exactly one of term, id or members)",
      json(withEntity({ ref: "s1", kind: "device-pair", role: "migration-source", term: "S3NR", members: [{ id: SPE_A }, { id: SPE_B }] })),
    ],
    ["an entity with none of term, id or members", json(withEntity({ ref: "e1", kind: "location", role: "service-location" }))],
    ["an entity with no ref", json(withEntity({ kind: "location", role: "service-location", term: "Northcote" }))],
    ["an entity with an empty ref", json(withEntity({ ref: "", kind: "location", role: "service-location", term: "Northcote" }))],
    ["an entity with no kind", json(withEntity({ ref: "e1", role: "service-location", term: "Northcote" }))],
    ["an entity kind that is not a kebab-case name", json(withEntity({ ref: "e1", kind: "Location", role: "service-location", term: "Northcote" }))],
    ["an entity with no role", json(withEntity({ ref: "e1", kind: "location", term: "Northcote" }))],
    ["an entity that is not an object", json({ ...resolveRequest(PAIR), scope: { entities: ["s1"] } })],
    ["no entities", json({ ...resolveRequest(PAIR), scope: { entities: [] } })],
    ["no scope.entities", json({ ...resolveRequest(PAIR), scope: {} })],
    // a schema failure in any entity fails the whole request, whatever the other entities are
    [
      "a pair, then an entity with an empty members array",
      json({ ...resolveRequest(PAIR), scope: { entities: [PAIR_ENTITY, { ref: "s2", kind: "device-pair", role: "migration-source", members: [] }] } }),
    ],
    [
      "an entity that is not a pair, then a pair with a member that is not an object",
      json({
        ...resolveRequest(PAIR),
        scope: { entities: [locationEntity("e1"), { ref: "s2", kind: "device-pair", role: "migration-source", members: ["S3NR-SPE-201", "S3NR-SPE-202"] }] },
      }),
    ],
    [
      "a pair, then a location with both term and id",
      json({
        ...resolveRequest(PAIR),
        scope: { entities: [PAIR_ENTITY, { ref: "e2", kind: "location", role: "service-location", term: "Northcote", id: "NCOE" }] },
      }),
    ],
    [
      "a pair, then an entity with no ref",
      json({ ...resolveRequest(PAIR), scope: { entities: [PAIR_ENTITY, { kind: "location", role: "service-location", term: "Northcote" }] } }),
    ],
  ];

  for (const [name, request] of cases) {
    it(`rejects ${name}`, async (t) => {
      const { api } = speSite();
      const s = await startAdapter({ api });
      t.after(s.close);
      const reply = await send(s.base, ROUTE, { method: "POST", ...request });
      assertProblem(reply, 400);
      assert.equal(api.calls.length, 0, "a rejected request must not reach Episteme");
    });
  }

  // Contract section 3, Call: the contract version is in the path, never in the body, and the schema rejects a
  // contractVersion member whatever its value.
  for (const [what, value] of [
    ["v1", "v1"],
    ["1", "1"],
    ["an unknown version", "v9"],
    ["an empty string", ""],
    ["null", null],
  ] as const) {
    it(`rejects a body that carries contractVersion (${what}): 400 INVALID_REQUEST`, async (t) => {
      const { api } = speSite();
      const s = await startAdapter({ api });
      t.after(s.close);
      const problem = assertProblem(await send(s.base, ROUTE, { method: "POST", ...json({ ...resolveRequest(PAIR), contractVersion: value }) }), 400);
      assert.equal(problem.code, "INVALID_REQUEST");
      assert.equal(api.calls.length, 0, "a rejected request must not reach Episteme");
    });
  }

  // Contract section 3, Call: one call, so no body names an operation, and the schema rejects an operation member
  // whatever its value. Such a body is an invalid request like any other schema failure; there is no
  // UNSUPPORTED_OPERATION any more.
  for (const [what, value] of [
    ["resolve, the old call's own name", "resolve"],
    ["revalidate", "revalidate"],
    ["profile", "profile"],
    ["an unknown name", "frobnicate"],
    ["an empty string", ""],
    ["null", null],
  ] as const) {
    it(`rejects a body that carries operation (${what}): 400 INVALID_REQUEST`, async (t) => {
      const { api } = speSite();
      const s = await startAdapter({ api });
      t.after(s.close);
      const problem = assertProblem(await send(s.base, ROUTE, { method: "POST", ...json({ ...resolveRequest(PAIR), operation: value }) }), 400);
      assert.equal(problem.code, "INVALID_REQUEST");
      assert.equal(api.calls.length, 0, "a rejected request must not reach Episteme");
    });
  }

  it("rejects a gzip body that carries operation too: 400 INVALID_REQUEST", async (t) => {
    const { api } = speSite();
    const s = await startAdapter({ api });
    t.after(s.close);
    const problem = assertProblem(await postResolve(s.base, { ...resolveRequest(PAIR), operation: "resolve" }, { gzip: true }), 400);
    assert.equal(problem.code, "INVALID_REQUEST");
    assert.equal(api.calls.length, 0, "a rejected request must not reach Episteme");
  });
});

// Issue 11: these six requests were answered 400 before. They are valid under the request schema, so each is answered
// 200 in the body, with its own result and a domain issue code, and still never reaches Episteme.
describe("request validation: a schema-valid request is never answered 400, and Episteme is never called for what is not admitted", () => {
  const FORMER_400: Array<[string, ReturnType<typeof withEntity>, string]> = [
    ["no device-pair entity", withEntity({ ref: "e1", kind: "location", role: "service-location", term: "Northcote" }), "unsupported-entity"],
    ["a device pair with one member", pairOf([SPE_A]), "unsupported-entity"],
    ["a device pair with three members", pairOf([SPE_A, SPE_B, "S3NR-SPE-203"]), "unsupported-entity"],
    ["the same box twice", pairOf([SPE_A, SPE_A]), "invalid-box-id"],
    ["a box name with a path in it", pairOf([SPE_A, "../../etc/passwd"]), "invalid-box-id"],
    ["a box name with a space in it", pairOf([SPE_A, "S3NR SPE 202"]), "invalid-box-id"],
  ];

  for (const [name, request, code] of FORMER_400) {
    it(`${name}: HTTP 200, needs-enrichment, issue ${code}, one result, and no Episteme call`, async (t) => {
      const { api } = speSite();
      const s = await startAdapter({ api });
      t.after(s.close);
      const body = okBody(await send(s.base, ROUTE, { method: "POST", ...json(request) }));
      const ref = String(request.scope.entities[0]?.ref);
      assert.equal(body.status, "needs-enrichment");
      assert.deepEqual(
        (body.entities ?? []).map((e) => [e.ref, e.resolution]),
        [[ref, "needs-enrichment"]],
      );
      assert.ok((body.issues ?? []).some((issue) => issue.code === code && issue.ref === ref), `issues: ${JSON.stringify(body.issues)}`);
      assert.equal(api.calls.length, 0, "an entity that is not admitted must not reach Episteme");
    });
  }

  it("a request with several entities is answered HTTP 200 with a result for each, not 400", async (t) => {
    const { api } = speSite();
    const s = await startAdapter({ api });
    t.after(s.close);
    const body = okBody(await postResolve(s.base, resolveRequestFor([pairEntity("s1", PAIR), locationEntity("e2")])));
    assert.deepEqual(
      (body.entities ?? []).map((e) => e.ref),
      ["s1", "e2"],
    );
    assert.ok(api.calls.length > 0, "the admissible pair is grounded");
  });
});

describe("bearer token (ADAPTER_TOKEN)", () => {
  const TOKEN = "s3cret-token";

  it("refuses a call with no token, a wrong token or the wrong scheme, before reading the body", async (t) => {
    const { api } = speSite();
    const s = await startAdapter({ api, token: TOKEN });
    t.after(s.close);
    for (const authorization of [undefined, "Bearer nope", "Bearer s3cret-token-and-more", "Basic s3cret-token"]) {
      const reply = await postResolve(s.base, resolveRequest(PAIR), authorization ? { headers: { authorization } } : {});
      assert.equal(reply.status, 401, `authorization ${String(authorization)}`);
      assert.equal(reply.headers["www-authenticate"], "Bearer");
    }
    const malformed = await send(s.base, ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(malformed.status, 401, "an unauthenticated caller learns nothing about its body");
    assert.equal(api.calls.length, 0, "an unauthorised call must not reach Episteme");
  });

  it("accepts the right token", async (t) => {
    const s = await startAdapter({ api: speSite().api, token: TOKEN });
    t.after(s.close);
    const body = okBody(await postResolve(s.base, resolveRequest(PAIR), { token: TOKEN }));
    assert.equal(body.status, "ok");
  });

  it("leaves /health and /ready open for probes", async (t) => {
    const s = await startAdapter({ api: speSite().api, token: TOKEN });
    t.after(s.close);
    assert.equal((await send(s.base, "/health")).status, 200);
    assert.equal((await send(s.base, "/ready")).status, 200);
  });
});

describe("request log", () => {
  it("logs each request with its path, status and duration", async (t) => {
    const s = await startAdapter({ api: speSite().api });
    t.after(s.close);
    await send(s.base, "/health");
    const last = s.logs.at(-1);
    assert.equal(last?.path, "/health");
    assert.equal(last?.status, 200);
    assert.equal(typeof last?.ms, "number");
  });

  it("never logs the bearer token", async (t) => {
    const s = await startAdapter({ api: speSite().api, token: "s3cret-token" });
    t.after(s.close);
    await postResolve(s.base, { ...resolveRequest(PAIR), ...identity({ requestId: "req-log-1" }) }, { token: "s3cret-token" });
    await postResolve(s.base, resolveRequest(PAIR), { token: "wrong-token-value" });
    assert.ok(s.logs.length >= 2, "both calls are logged");
    assert.ok(!JSON.stringify(s.logs).includes("s3cret-token"));
    assert.ok(!JSON.stringify(s.logs).includes("wrong-token-value"));
  });
});
