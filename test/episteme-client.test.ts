import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EpistemeClient } from "../src/episteme-client.ts";
import { AdapterError } from "../src/errors.ts";
import type { CallOptions, EpistemeApiWithOptions, GraphVersion } from "./helpers.ts";

const KEY = "kpi_super_secret_key_value";
const KP = "sha256:" + "ab".repeat(8);

type Step = Response | Error;
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

/**
 * A fetch that plays back the given replies in order and records each request. Once they are used up it gives what
 * `rest` makes (a new reply each time), or fails the test run with an unexpected request when there is no `rest`.
 */
function scripted(steps: Step[], rest?: () => Step) {
  const requests: Array<{ url: URL; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    requests.push({ url: new URL(String(input)), headers: { ...(init?.headers as Record<string, string>) } });
    const step = steps.shift() ?? rest?.();
    if (!step) throw new Error("unexpected extra request");
    if (step instanceof Error) throw step;
    return step;
  }) as typeof fetch;
  return { fetchImpl, requests };
}

const client = (steps: Step[], extra: { maxRetries?: number; rest?: () => Step } = {}) => {
  const { rest, ...options } = extra;
  const s = scripted(steps, rest);
  const sleeps: number[] = [];
  const c = new EpistemeClient({
    baseUrl: "https://episteme.example/api/v1/knowledge/",
    ontologyId: "1000053",
    apiKey: KEY,
    minIntervalMs: 0,
    fetchImpl: s.fetchImpl,
    sleep: async (ms) => void sleeps.push(ms),
    ...options,
  });
  return { c, requests: s.requests, sleeps };
};

const asAdapterError = async (promise: Promise<unknown>): Promise<AdapterError> => {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof AdapterError, `expected AdapterError, got ${String(err)}`);
    return err;
  }
  throw new assert.AssertionError({ message: "expected a rejection" });
};

describe("EpistemeClient", () => {
  it("sends the key as X-API-Key and builds the neighbours URL with filters", async () => {
    const { c, requests } = client([json({ things: [], nextCursor: null })]);
    await c.neighbours(KP, { class: "Service", relationship: "DEVICE_SUPPORTS_SERVICE" });
    const [r] = requests;
    assert.ok(r);
    assert.equal(r.url.pathname, `/api/v1/knowledge/ontologies/1000053/things/${KP}/neighbours`);
    assert.equal(r.url.searchParams.get("class"), "Service");
    assert.equal(r.url.searchParams.get("relationship"), "DEVICE_SUPPORTS_SERVICE");
    assert.equal(r.url.searchParams.get("depth"), "1");
    assert.equal(r.url.searchParams.get("limit"), "500");
    assert.equal(r.headers["X-API-Key"], KEY);
  });

  it("follows the paging cursor until there is none", async () => {
    const thing = (n: string) => ({ kpId: KP, class: "PhysicalInterface", name: n, fields: {} });
    const { c, requests } = client([
      json({ things: [thing("a")], nextCursor: "page2" }),
      json({ things: [thing("b")], nextCursor: "page3" }),
      json({ things: [thing("c")], nextCursor: null }),
    ]);
    const things = await c.neighbours(KP, { class: "PhysicalInterface" });
    assert.deepEqual(things.map((t) => t.name), ["a", "b", "c"]);
    assert.equal(requests[0]?.url.searchParams.get("cursor"), null);
    assert.equal(requests[1]?.url.searchParams.get("cursor"), "page2");
    assert.equal(requests[2]?.url.searchParams.get("cursor"), "page3");
  });

  it("refuses a kpId that does not look like one (it goes into the URL path)", async () => {
    const { c, requests } = client([]);
    const err = await asAdapterError(c.neighbours("../../etc/passwd", { class: "Device" }));
    assert.equal(err.code, "BAD_KPID");
    assert.equal(requests.length, 0);
  });

  it("retries on 429, waiting as long as Retry-After says", async () => {
    const { c, requests, sleeps } = client([
      new Response("{}", { status: 429, headers: { "retry-after": "3" } }),
      json({ things: [], nextCursor: null }),
    ]);
    await c.neighbours(KP, { class: "Device" });
    assert.equal(requests.length, 2);
    assert.deepEqual(sleeps, [3000]);
  });

  it("backs off exponentially on 503 without a Retry-After", async () => {
    const { c, sleeps } = client([new Response("{}", { status: 503 }), new Response("{}", { status: 503 }), json({ things: [], nextCursor: null })]);
    await c.neighbours(KP, { class: "Device" });
    assert.deepEqual(sleeps, [500, 1000]);
  });

  it("gives up after the retry budget and says so", async () => {
    const { c, requests } = client(
      [new Response("{}", { status: 503 }), new Response("{}", { status: 503 }), new Response("{}", { status: 503 })],
      { maxRetries: 2 },
    );
    const err = await asAdapterError(c.neighbours(KP, { class: "Device" }));
    assert.equal(requests.length, 3);
    assert.equal(err.status, 502);
    // issue 24: a 503 on every try is an outage the retries confirmed, not the code of one bad reply
    assert.equal(err.code, "UPSTREAM_UNAVAILABLE");
  });

  it("reports a refused key as a gateway problem and never echoes the key", async () => {
    const { c } = client([json({ code: "FORBIDDEN", detail: "key refused" }, { status: 403 })]);
    const err = await asAdapterError(c.findDeviceByName("S3NR-SPE-201"));
    assert.equal(err.status, 502);
    assert.equal(err.code, "UPSTREAM_AUTH");
    assert.match(err.message, /HTTP 403/);
    assert.ok(!err.message.includes(KEY));
  });

  it("keeps only the HTTP status in the message: no code, message, detail or title from Episteme's reply", async () => {
    const markers = ["ZZUPCODE-Q7X", "ZZUPMESSAGE-Q7X", "ZZUPDETAIL-Q7X", "ZZUPTITLE-Q7X"];
    for (const status of [400, 404, 500]) {
      const { c, requests, sleeps } = client([
        json({ code: markers[0], message: markers[1], detail: markers[2], title: markers[3] }, { status }),
      ]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 1, `HTTP ${status} is not retried: exactly one try is made`); // issue 24
      assert.deepEqual(sleeps, [], `HTTP ${status} is not retried: no wait`);
      assert.equal(err.code, "UPSTREAM_ERROR", "the adapter's own code is unchanged");
      assert.match(err.message, new RegExp(`HTTP ${status}`), "the HTTP status is kept");
      for (const marker of markers) assert.ok(!err.message.includes(marker), `HTTP ${status}: the message carries ${marker}`);
    }
  });

  it("the same when only a title or only a code comes back, and when the reply is not JSON", async () => {
    // issue 24: a 502 is an outage sign that is retried, so it is given on every try; the message keeps only its status
    for (const reply of [
      () => json({ title: "ZZUPTITLE-Q7X: limit too big" }, { status: 400 }),
      () => json({ code: "ZZUPCODE-Q7X" }, { status: 400 }),
      () => new Response("<html>ZZUPTEXT-Q7X</html>", { status: 502 }),
    ]) {
      const { c } = client([], { rest: reply });
      const err = await asAdapterError(c.dataAsOf());
      assert.match(err.message, /HTTP (400|502)/);
      assert.doesNotMatch(err.message, /ZZUP/);
      assert.doesNotMatch(err.message, /\(.*\)/, "no parenthesised upstream text after the status");
    }
  });

  it("a refused key and an exhausted retry budget carry no upstream text either", async () => {
    const refused = client([json({ code: "ZZUPCODE-Q7X", detail: "ZZUPDETAIL-Q7X" }, { status: 403 })]);
    const auth = await asAdapterError(refused.c.findDeviceByName("S3NR-SPE-201"));
    assert.equal(auth.code, "UPSTREAM_AUTH");
    assert.doesNotMatch(auth.message, /ZZUP/);

    const exhausted = client(
      [1, 2, 3].map(() => json({ code: "ZZUPCODE-Q7X", detail: "ZZUPDETAIL-Q7X" }, { status: 503 })),
      { maxRetries: 2 },
    );
    const gaveUp = await asAdapterError(exhausted.c.dataAsOf());
    assert.equal(gaveUp.code, "UPSTREAM_UNAVAILABLE"); // issue 24: a 503 on every try
    assert.match(gaveUp.message, /HTTP 503/);
    assert.doesNotMatch(gaveUp.message, /ZZUP/);
  });

  it("turns a network failure into UPSTREAM_UNREACHABLE without leaking the key, when no retry is allowed", async () => {
    // issue 24: a network failure is retried now, so with no retries the one try is the only evidence: still UNREACHABLE
    const { c, requests } = client([new Error(`connect failed with header X-API-Key: ${KEY}`)], { maxRetries: 0 });
    const err = await asAdapterError(c.dataAsOf());
    assert.equal(requests.length, 1);
    assert.equal(err.code, "UPSTREAM_UNREACHABLE");
    assert.ok(!err.message.includes(KEY));
  });

  it("turns a network failure on every try into UPSTREAM_UNAVAILABLE after 4 tries, without leaking the key", async () => {
    const { c, requests, sleeps } = client([], { rest: () => new Error(`connect failed with header X-API-Key: ${KEY}`) });
    const err = await asAdapterError(c.dataAsOf());
    assert.equal(requests.length, 4, "the first try and 3 retries");
    assert.deepEqual(sleeps, [500, 1000, 2000]);
    assert.equal(err.code, "UPSTREAM_UNAVAILABLE");
    assert.ok(!err.message.includes(KEY));
  });

  it("turns a timeout into a 504", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { c, requests, sleeps } = client([timeout]);
    const err = await asAdapterError(c.dataAsOf());
    assert.equal(requests.length, 1, "a call with no reply in 8 s is slow, not down: exactly one try is made"); // issue 24
    assert.deepEqual(sleeps, []);
    assert.equal(err.status, 504);
    assert.equal(err.code, "UPSTREAM_TIMEOUT");
  });

  it("rejects a reply that is not JSON", async () => {
    const { c } = client([new Response("<html>nope</html>", { status: 200 })]);
    assert.equal((await asAdapterError(c.dataAsOf())).code, "UPSTREAM_BAD_JSON");
  });

  it("finds a device by exact name, or undefined", async () => {
    const hit = { kpId: KP, class: "Device", name: "S3NR-SPE-201", fields: {} };
    const { c, requests } = client([json({ items: [hit] }), json({ items: [] })]);
    assert.deepEqual(await c.findDeviceByName("S3NR-SPE-201"), hit);
    assert.equal(await c.findDeviceByName("NOPE-SPE-999"), undefined);
    assert.equal(requests[0]?.url.searchParams.get("class"), "Device");
    assert.equal(requests[0]?.url.searchParams.get("name"), "S3NR-SPE-201");
    assert.equal(requests[0]?.url.searchParams.get("metrics"), "none");
  });

  it("reads the data date from /freshness", async () => {
    const { c } = client([json({ graph: { dataAsOf: "2026-11-30" } })]);
    assert.equal(await c.dataAsOf(), "2026-11-30");
  });

  it("walk passes the depth and merges things and edges across pages", async () => {
    const t = (kp: string, cls: string, name: string) => ({ kpId: kp, class: cls, name, fields: {} });
    const pi = t(KP, "PhysicalInterface", "s1xx-e-701");
    const svc = t("sha256:" + "cd".repeat(8), "Service", "SVC-1");
    const { c, requests } = client([
      json({ things: [pi], relationships: [{ from: KP, type: "DEVICE_HAS_PHYSICALINTERFACE", to: pi.kpId }], nextCursor: "next" }),
      json({ things: [svc], relationships: [{ from: pi.kpId, type: "PHYSICALINTERFACE_SUPPORTS_SERVICE", to: svc.kpId }], nextCursor: null }),
    ]);
    const walk = await c.walk(KP, { class: "Service", depth: 2 });
    assert.deepEqual(walk.things.map((x) => x.name), ["s1xx-e-701", "SVC-1"]);
    assert.deepEqual(walk.relationships.map((r) => r.type), ["DEVICE_HAS_PHYSICALINTERFACE", "PHYSICALINTERFACE_SUPPORTS_SERVICE"]);
    assert.equal(requests[0]?.url.searchParams.get("depth"), "2");
    assert.equal(requests[1]?.url.searchParams.get("cursor"), "next");
  });

  it("walk copes with a page that has no relationships field", async () => {
    const { c } = client([json({ things: [], nextCursor: null })]);
    assert.deepEqual(await c.walk(KP, { class: "Service", depth: 2 }), { things: [], relationships: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The call options pinned in helpers.ts (CallOptions), on the real client: the graph version of every reply (CR-002)
// and the build's AbortSignal through the limiter queue, fetch, the retry wait and paging (CR-003).
// ---------------------------------------------------------------------------------------------------------------

const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(condition(), "the condition never held");
};

const settled = (promise: Promise<unknown>): Promise<"resolved" | "rejected"> =>
  promise.then(
    () => "resolved" as const,
    () => "rejected" as const,
  );

const graph = (id: string): GraphVersion => ({ id, loadedAt: "2026-12-05T02:42:47Z", dataAsOf: "2026-12-05" });

function bareClient(fetchImpl: typeof fetch, extra: { maxConcurrent?: number; sleep?: (ms: number) => Promise<void> } = {}): EpistemeApiWithOptions {
  return new EpistemeClient({
    baseUrl: "https://episteme.example/api/v1/knowledge/",
    ontologyId: "1000053",
    apiKey: KEY,
    minIntervalMs: 0,
    timeoutMs: 60_000,
    fetchImpl,
    ...extra,
  });
}

describe("EpistemeClient call options: graph version and abort", () => {
  it("reports the about.graphVersion of every /things and neighbours reply, page by page", async () => {
    const hit = { kpId: KP, class: "Device", name: "S3NR-SPE-201", fields: {} };
    const s = scripted([
      json({ items: [hit], about: { graphVersion: graph("g-1") } }),
      json({ things: [], nextCursor: "page2", about: { graphVersion: graph("g-1") } }),
      json({ things: [], nextCursor: null, about: { graphVersion: graph("g-2") } }),
    ]);
    const api = bareClient(s.fetchImpl);
    const seen: Array<GraphVersion | undefined> = [];
    const options: CallOptions = { onGraphVersion: (v) => void seen.push(v) };
    assert.deepEqual(await api.findDeviceByName("S3NR-SPE-201", options), hit);
    await api.walk(KP, { class: "Service", depth: 2 }, options);
    assert.deepEqual(
      seen.map((v) => v?.id),
      ["g-1", "g-1", "g-2"],
      "one report per reply: the /things reply, then each neighbours page",
    );
    assert.equal(seen[0]?.dataAsOf, "2026-12-05");
  });

  it("reports undefined for a reply with no graph version, so a build cannot count it as consistent", async () => {
    const s = scripted([json({ things: [], nextCursor: null })]);
    const seen: Array<GraphVersion | undefined> = [];
    await bareClient(s.fetchImpl).neighbours(KP, { class: "Device" }, { onGraphVersion: (v) => void seen.push(v) });
    assert.deepEqual(seen, [undefined], "one report for the reply, with no graph version");
  });

  it("a call whose signal is already aborted never reaches fetch", async () => {
    const s = scripted([json({ items: [] })]);
    const controller = new AbortController();
    controller.abort();
    const outcome = await settled(bareClient(s.fetchImpl).findDeviceByName("S3NR-SPE-201", { signal: controller.signal }));
    assert.equal(s.requests.length, 0, "no request for an aborted call");
    assert.equal(outcome, "rejected");
  });

  it("an abort while the call waits in the limiter queue: it never reaches fetch", async () => {
    const requests: URL[] = [];
    let releaseFirst: () => void = () => {};
    const fetchImpl = (async (input: URL | string) => {
      requests.push(new URL(String(input)));
      if (requests.length === 1) await new Promise<void>((resolve) => (releaseFirst = resolve));
      return json({ items: [] });
    }) as typeof fetch;
    const api = bareClient(fetchImpl, { maxConcurrent: 1 });
    const first = api.findDeviceByName("S3NR-SPE-201");
    await until(() => requests.length === 1);
    const controller = new AbortController();
    const queued = settled(api.findDeviceByName("S3NR-SPE-202", { signal: controller.signal }));
    controller.abort();
    releaseFirst();
    await first;
    assert.equal(await queued, "rejected", "the queued call rejects once aborted");
    assert.equal(requests.length, 1, "the aborted call never reached fetch");
  });

  it("an abort while fetch is running aborts that fetch", async () => {
    let fetchSignal: AbortSignal | undefined;
    let finish: () => void = () => {};
    const fetchImpl = ((_input: URL | string, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        finish = () => resolve(json({ items: [] }));
        fetchSignal?.addEventListener("abort", () => reject(fetchSignal?.reason), { once: true });
      });
    }) as typeof fetch;
    const controller = new AbortController();
    const outcome = settled(bareClient(fetchImpl).findDeviceByName("S3NR-SPE-201", { signal: controller.signal }));
    await until(() => fetchSignal !== undefined);
    controller.abort();
    const reached = fetchSignal?.aborted === true;
    finish(); // a fetch that missed the abort answers now, so nothing hangs
    assert.ok(reached, "the build's abort reaches the running fetch's signal");
    assert.equal(await outcome, "rejected");
  });

  it("an abort during a retry wait: no further attempt", async () => {
    const controller = new AbortController();
    const s = scripted([new Response("{}", { status: 503 }), json({ things: [], nextCursor: null })]);
    const api = bareClient(s.fetchImpl, { sleep: async () => controller.abort() });
    const outcome = await settled(api.neighbours(KP, { class: "Device" }, { signal: controller.signal }));
    assert.equal(s.requests.length, 1, "no attempt after the abort");
    assert.equal(outcome, "rejected");
  });

  it("an abort between pages: no further page is fetched", async () => {
    const controller = new AbortController();
    const s = scripted([json({ things: [], nextCursor: "page2" }), json({ things: [], nextCursor: null })]);
    const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
      const reply = await s.fetchImpl(input, init);
      controller.abort(); // the build is aborted while page 1 is answered
      return reply;
    }) as typeof fetch;
    const outcome = await settled(bareClient(fetchImpl).walk(KP, { class: "Service", depth: 2 }, { signal: controller.signal }));
    assert.equal(s.requests.length, 1, "no page after the abort");
    assert.equal(outcome, "rejected");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// CR-010 (round 5): the limiter's waiting queue has a hard bound, the client option `maxQueued`. A call that finds
// every slot busy and the queue full is refused at once with a busy AdapterError (HTTP 503, code UPSTREAM_BUSY),
// which the resolver answers as `unavailable` (busy). It never reaches fetch.
// ---------------------------------------------------------------------------------------------------------------

/** The promise, or a rejection naming what is still waiting once `ms` has passed. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still waiting after ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

describe("EpistemeClient waiting queue bound (CR-010)", () => {
  it("with 1 slot and maxQueued 2: the fourth call is refused at once as busy, never reaches fetch, and the queue drains normally", async () => {
    const requests: string[] = [];
    let releaseFirst: () => void = () => {};
    const fetchImpl = (async (input: URL | string) => {
      requests.push(new URL(String(input)).searchParams.get("name") ?? "");
      if (requests.length === 1) await new Promise<void>((resolve) => (releaseFirst = resolve));
      return json({ items: [] });
    }) as typeof fetch;
    const api = new EpistemeClient({
      baseUrl: "https://episteme.example/api/v1/knowledge/",
      ontologyId: "1000053",
      apiKey: KEY,
      minIntervalMs: 0,
      timeoutMs: 60_000,
      fetchImpl,
      maxConcurrent: 1,
      maxQueued: 2,
    });
    try {
      const running = api.findDeviceByName("BOX-A");
      await until(() => requests.length === 1);
      const queued = [api.findDeviceByName("BOX-B"), api.findDeviceByName("BOX-C")];
      const err = await asAdapterError(within(api.findDeviceByName("BOX-D"), 200, "a call beyond maxQueued"));
      assert.equal(err.status, 503, "busy is a gateway problem, answered unavailable");
      assert.equal(err.code, "UPSTREAM_BUSY");
      assert.ok(!err.message.includes(KEY), "the message never carries the key");
      assert.deepEqual(requests, ["BOX-A"], "the refused call never reached fetch, and the queued ones wait");

      releaseFirst();
      await running;
      await Promise.all(queued);
      assert.equal(await api.findDeviceByName("BOX-E"), undefined, "once the queue drains a new call is admitted");
      assert.deepEqual(requests, ["BOX-A", "BOX-B", "BOX-C", "BOX-E"], "the queued calls ran in order; the refused one never did");
    } finally {
      releaseFirst();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Issue 24: the outage signs are retried, and a call whose every try failed with one is UPSTREAM_UNAVAILABLE.
// An outage sign is a refused or broken connection, a 502, a 503 or a 504, like 429 retried up to 3 times (4 tries in
// all), waiting 0.5, 1 and 2 s or the reply's Retry-After (at most 30 s). Not retried: a 500, any other 4xx, a reply
// that is not JSON, the adapter's own queue refusal, and the 8 s call timeout (a call with no reply in 8 s is slow,
// not down). The new code is given only when every try failed with an outage sign; otherwise the call fails with the
// code of the last try, and a fault that is not retried ends the call at once with its own code.
// ---------------------------------------------------------------------------------------------------------------

/** What fetch rejects with when the connection fails: a TypeError whose cause is the system error. */
const connectionFailure = (code: string, text: string): Error =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`${text} X-API-Key: ${KEY}`), { code }) });

const UP = ["ZZUPCODE-Q7X", "ZZUPDETAIL-Q7X"];
/** A reply with an HTTP status whose body carries text the adapter must never repeat. */
const faulty = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ code: UP[0], detail: UP[1] }), { status, headers: { "content-type": "application/json", ...headers } });
/** A reply whose body is cut off by the connection after the status line. */
const cutOff = (): Response =>
  new Response(new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated"))}), { status: 200 });
const timedOut = (): Error => Object.assign(new Error("timed out"), { name: "TimeoutError" });
const OK = (): Response => json({ things: [], nextCursor: null });

interface Outage {
  name: string;
  /** A new failed try of this kind. */
  make: () => Step;
}

/** Every way one try can fail that says the Knowledge Plane is down. */
const OUTAGES: Outage[] = [
  { name: "a refused connection", make: () => connectionFailure("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:443") },
  { name: "a connection reset", make: () => connectionFailure("ECONNRESET", "read ECONNRESET") },
  { name: "a name lookup that fails", make: () => connectionFailure("ENOTFOUND", "getaddrinfo ENOTFOUND episteme.example") },
  { name: "a TLS failure", make: () => connectionFailure("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate") },
  { name: "a body cut off by the connection", make: cutOff },
  { name: "a 502", make: () => faulty(502) },
  { name: "a 503", make: () => faulty(503) },
  { name: "a 504", make: () => faulty(504) },
];
const outage = (name: string): Outage => {
  const found = OUTAGES.find((o) => o.name === name);
  assert.ok(found, `no outage ${name}`);
  return found;
};

const WAITS = [500, 1000, 2000];

/** A call that must fail with an error that carries no key and no text of the upstream reply. */
function assertNoLeak(err: AdapterError, label: string): void {
  assert.ok(!err.message.includes(KEY), `${label}: the message carries the key`);
  for (const text of UP) assert.ok(!err.message.includes(text), `${label}: the message carries upstream text ${text}`);
}

describe("EpistemeClient retries of an outage (issue 24)", () => {
  for (const o of OUTAGES) {
    it(`${o.name} on every try: 4 tries, waits of 0.5, 1 and 2 s, then UPSTREAM_UNAVAILABLE`, async () => {
      const { c, requests, sleeps } = client([], { rest: o.make });
      const err = await asAdapterError(c.neighbours(KP, { class: "Device" }));
      assert.equal(requests.length, 4, "the first try and 3 retries");
      assert.deepEqual(sleeps, WAITS);
      assert.equal(err.code, "UPSTREAM_UNAVAILABLE");
      assert.ok(err.status >= 500, `the resolver answers an upstream failure of status 500 or more as unavailable; got ${err.status}`);
      assertNoLeak(err, o.name);
    });
  }

  it("a mix of outage causes across the tries is UPSTREAM_UNAVAILABLE too", async () => {
    for (const names of [
      ["a refused connection", "a 502", "a 503", "a 504"],
      ["a 504", "a body cut off by the connection", "a connection reset", "a 503"],
      ["a 503", "a 503", "a name lookup that fails", "a 502"],
    ]) {
      const { c, requests, sleeps } = client(names.map((name) => outage(name).make()));
      const err = await asAdapterError(c.neighbours(KP, { class: "Device" }));
      assert.equal(requests.length, 4, `${names.join(", ")}: 4 tries`);
      assert.deepEqual(sleeps, WAITS, `${names.join(", ")}: the waits`);
      assert.equal(err.code, "UPSTREAM_UNAVAILABLE", names.join(", "));
      assertNoLeak(err, names.join(", "));
    }
  });

  it("honours the retry budget the client is given: maxRetries 1 makes 2 tries, then UPSTREAM_UNAVAILABLE", async () => {
    const { c, requests, sleeps } = client([], { maxRetries: 1, rest: outage("a refused connection").make });
    const err = await asAdapterError(c.dataAsOf());
    assert.equal(requests.length, 2);
    assert.deepEqual(sleeps, [500]);
    assert.equal(err.code, "UPSTREAM_UNAVAILABLE");
  });

  for (const o of OUTAGES) {
    it(`${o.name}, then a 200 on the second try: the reply, after one wait of 0.5 s, never an error`, async () => {
      const { c, requests, sleeps } = client([o.make(), OK()]);
      assert.deepEqual(await c.neighbours(KP, { class: "Device" }), []);
      assert.equal(requests.length, 2);
      assert.deepEqual(sleeps, [500]);
    });
  }

  it("three outage tries, then a 200 on the fourth try: the reply, after the three waits", async () => {
    const { c, requests, sleeps } = client([outage("a 504").make(), outage("a refused connection").make(), outage("a 502").make(), OK()]);
    assert.deepEqual(await c.neighbours(KP, { class: "Device" }), []);
    assert.equal(requests.length, 4);
    assert.deepEqual(sleeps, WAITS);
  });

  describe("an outage sign mixed with a fault that is not an outage sign", () => {
    it("a 503 then a 500: UPSTREAM_ERROR after 2 tries", async () => {
      const { c, requests, sleeps } = client([faulty(503), faulty(500)]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 2);
      assert.deepEqual(sleeps, [500]);
      assert.equal(err.code, "UPSTREAM_ERROR");
      assert.match(err.message, /HTTP 500/);
    });

    it("a 503 then a 404: UPSTREAM_ERROR after 2 tries", async () => {
      const { c, requests, sleeps } = client([faulty(503), faulty(404)]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 2);
      assert.deepEqual(sleeps, [500]);
      assert.equal(err.code, "UPSTREAM_ERROR");
      assert.match(err.message, /HTTP 404/);
    });

    it("a refused connection then a call timeout: UPSTREAM_TIMEOUT after 2 tries", async () => {
      const { c, requests, sleeps } = client([outage("a refused connection").make(), timedOut()]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 2);
      assert.deepEqual(sleeps, [500]);
      assert.equal(err.code, "UPSTREAM_TIMEOUT");
    });

    it("a 502 then a refused key: UPSTREAM_AUTH after 2 tries", async () => {
      const { c, requests } = client([faulty(502), faulty(401)]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 2);
      assert.equal(err.code, "UPSTREAM_AUTH");
    });

    it("three 503s then a 429: UPSTREAM_RATE_LIMITED after 4 tries", async () => {
      const { c, requests, sleeps } = client([faulty(503), faulty(503), faulty(503), faulty(429)]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 4);
      assert.deepEqual(sleeps, WAITS);
      assert.equal(err.code, "UPSTREAM_RATE_LIMITED");
    });

    it("a 429 then three 503s: the last try's code, never UPSTREAM_UNAVAILABLE (the key was throttled too)", async () => {
      const { c, requests, sleeps } = client([faulty(429), faulty(503), faulty(503), faulty(503)]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 4);
      assert.deepEqual(sleeps, WAITS);
      assert.notEqual(err.code, "UPSTREAM_UNAVAILABLE");
      assert.equal(err.code, "UPSTREAM_ERROR", "the last try's own code");
    });

    it("a 429 then three refused connections: never UPSTREAM_UNAVAILABLE either", async () => {
      const { c, requests } = client([faulty(429), ...[1, 2, 3].map(() => outage("a refused connection").make())]);
      const err = await asAdapterError(c.dataAsOf());
      assert.equal(requests.length, 4);
      assert.notEqual(err.code, "UPSTREAM_UNAVAILABLE");
      assert.equal(err.code, "UPSTREAM_UNREACHABLE", "the last try's own code");
    });
  });

  it("a 429 on every try: UPSTREAM_RATE_LIMITED after 4 tries, never UPSTREAM_UNAVAILABLE", async () => {
    const { c, requests, sleeps } = client([], { rest: () => faulty(429) });
    const err = await asAdapterError(c.dataAsOf());
    assert.equal(requests.length, 4, "the first try and 3 retries");
    assert.deepEqual(sleeps, WAITS);
    assert.equal(err.code, "UPSTREAM_RATE_LIMITED");
  });

  describe("what is not retried: one try, and the fault's own code", () => {
    const NOT_RETRIED: Array<{ name: string; make: () => Step; code: string }> = [
      { name: "a 500", make: () => faulty(500), code: "UPSTREAM_ERROR" },
      { name: "a 401", make: () => faulty(401), code: "UPSTREAM_AUTH" },
      { name: "a 403", make: () => faulty(403), code: "UPSTREAM_AUTH" },
      { name: "a 404", make: () => faulty(404), code: "UPSTREAM_ERROR" },
      { name: "a 200 that is not JSON", make: () => new Response("<html>nope</html>", { status: 200 }), code: "UPSTREAM_BAD_JSON" },
      { name: "a call timeout", make: timedOut, code: "UPSTREAM_TIMEOUT" },
    ];
    for (const fault of NOT_RETRIED) {
      it(`${fault.name}: exactly one try, no wait, ${fault.code}`, async () => {
        const { c, requests, sleeps } = client([], { rest: fault.make });
        const err = await asAdapterError(c.dataAsOf());
        assert.equal(requests.length, 1);
        assert.deepEqual(sleeps, []);
        assert.equal(err.code, fault.code);
      });
    }
  });

  for (const o of OUTAGES.filter((each) => ["a refused connection", "a 502", "a 503", "a 504"].includes(each.name))) {
    it(`${o.name}, then a retry that finds the call queue full: UPSTREAM_BUSY, and no further try`, async () => {
      // one slot and no room to wait: while the first call waits to retry, another call takes the slot
      const requests: string[] = [];
      let releaseOther: () => void = () => {};
      let endWait: () => void = () => {};
      let waiting = false;
      const fetchImpl = (async (input: URL | string) => {
        const name = new URL(String(input)).searchParams.get("name") ?? "";
        requests.push(name);
        if (name === "BOX-OTHER") {
          await new Promise<void>((resolve) => (releaseOther = resolve));
          return json({ items: [] });
        }
        const step = o.make();
        if (step instanceof Error) throw step;
        return step;
      }) as typeof fetch;
      const api = new EpistemeClient({
        baseUrl: "https://episteme.example/api/v1/knowledge/",
        ontologyId: "1000053",
        apiKey: KEY,
        minIntervalMs: 0,
        timeoutMs: 60_000,
        fetchImpl,
        maxConcurrent: 1,
        maxQueued: 0,
        sleep: () => {
          waiting = true;
          return new Promise<void>((resolve) => (endWait = resolve));
        },
      });
      let outcome: unknown;
      let finished = false;
      const first = api.findDeviceByName("BOX-FIRST").then(
        () => "resolved",
        (err: unknown) => (outcome = err),
      ).finally(() => (finished = true));
      let other: Promise<unknown> = Promise.resolve();
      try {
        await until(() => waiting || finished);
        assert.ok(waiting, "the failed first try was retried: the call waited before its next try");
        other = settled(api.findDeviceByName("BOX-OTHER"));
        await until(() => requests.includes("BOX-OTHER"));
        endWait(); // the first call's retry now finds the slot taken and no room to wait
        await first;
        assert.ok(outcome instanceof AdapterError, `expected AdapterError, got ${String(outcome)}`);
        assert.equal(outcome.code, "UPSTREAM_BUSY", "the refusal is handed back as it is: not retried, not turned into an outage");
        assert.deepEqual(requests, ["BOX-FIRST", "BOX-OTHER"], "the refused retry never reached fetch, and nothing else was tried");
      } finally {
        endWait();
        releaseOther();
        await other;
      }
    });
  }

  for (const o of OUTAGES.filter((each) => ["a refused connection", "a 502", "a 503", "a 504"].includes(each.name))) {
    it(`an abort during the wait after ${o.name}: the abort's reason comes back at once, and no further try starts`, async () => {
      const controller = new AbortController();
      const reason = new AdapterError(504, "OVER_LIFETIME", "The build did not finish within its lifetime.");
      const s = scripted([o.make(), OK()]);
      let waiting = false;
      // a wait that never ends by itself: only the abort can end the call
      const api = bareClient(s.fetchImpl, {
        sleep: () => {
          waiting = true;
          return new Promise<void>(() => {});
        },
      });
      let ended = false;
      const call = api
        .neighbours(KP, { class: "Device" }, { signal: controller.signal })
        .then(
          () => "resolved",
          (err: unknown) => err,
        )
        .finally(() => (ended = true));
      await until(() => waiting || ended);
      assert.ok(waiting, "the failed first try was retried: the call is waiting before its next try");
      controller.abort(reason);
      const outcome = await within(call, 500, "the call after its signal aborted in the retry wait");
      assert.equal(outcome, reason, "the signal's reason, not an error about the failed try");
      assert.equal(s.requests.length, 1, "no try after the abort");
    });
  }

  for (const status of [502, 503, 504]) {
    it(`a ${status} with a Retry-After is waited out as the reply says, as a 503 is`, async () => {
      const { c, sleeps } = client([faulty(status, { "retry-after": "3" }), OK()]);
      await c.neighbours(KP, { class: "Device" });
      assert.deepEqual(sleeps, [3000]);
    });

    it(`a ${status} with a Retry-After over 30 s is waited out for 30 s`, async () => {
      const { c, sleeps } = client([faulty(status, { "retry-after": "99" }), OK()]);
      await c.neighbours(KP, { class: "Device" });
      assert.deepEqual(sleeps, [30_000]);
    });
  }
});
