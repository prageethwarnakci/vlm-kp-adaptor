// How the adapter builds a pair's knowledge from Episteme (Intelligence Adapter Contract v1, sections 4, 10 and 11):
// every answer comes from one graph version; a fresh-required request reuses a cached answer or joins an in-flight
// build only when one probe call shows the same graph, and otherwise builds its own; the time budget answers the caller
// while the build carries on in the background, filling the cache when it ends consistent, until its lifetime aborts it
// and every Episteme call it holds or queues; and the number of distinct builds in flight, background ones included,
// is capped.
// Every test runs the real server over the in-memory Episteme of helpers.ts, which holds calls or reloads its graph
// on cue, so each case is deterministic; a deadline only turns a hang into a failure.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve as resolvePath } from "node:path";
import { describe, it } from "node:test";
import { EpistemeClient } from "../src/episteme-client.ts";
import { loggableCode, upstream } from "../src/errors.ts";
import type { NeighbourFilter, Thing, Walk, WalkFilter } from "../src/types.ts";
import {
  allNodes,
  delay,
  echoOf,
  isRfc3339DateTime,
  ofType,
  okBody,
  postResolve,
  type Reply,
  resolveRequest,
  type ResolveResponseBody,
  startAdapter,
  TIMED_OUT,
  waitFor,
  withDeadline,
  withRole,
} from "./contract-helpers.ts";
import { at, contextOnly, countingClock, manySites, turn, untilBuilding } from "./context-helpers.ts";
import { labelOf, serve } from "./episteme-http.ts";
import { type CallOptions, DEFAULT_GRAPH, FakeApi, type GraphVersion, lpeSite, speSite } from "./helpers.ts";

const SPE = ["S3NR-SPE-201", "S3NR-SPE-202"];
const ASR = ["S1SO-E-701", "S1SO-E-702"];
const NOW = new Date("2026-12-05T03:00:00.000Z");

/** Three graph loads, as Episteme stamps them on every reply in about.graphVersion. */
const G1: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-000000001204", loadedAt: "2026-12-04T02:41:10Z", dataAsOf: "2026-12-04" };
const G2: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-000000001205", loadedAt: "2026-12-05T02:42:47Z", dataAsOf: "2026-12-05" };
/** A same-day reload: a new graph id, the same data date as G2. */
const G3: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-00000000120b", loadedAt: "2026-12-05T14:05:00Z", dataAsOf: "2026-12-05" };

/** Marks each fact with the graph it was read from: a device's installDate, a service's operatingStatus. */
function stampGraph(t: Thing, graph: GraphVersion): Thing {
  if (t.class === "Device") return { ...t, fields: { ...t.fields, installDate: `graph ${graph.id}` } };
  if (t.class === "Service") return { ...t, fields: { ...t.fields, operatingStatus: `graph ${graph.id}` } };
  return t;
}

/** The graph ids the old boxes and services of an answer were read from, sorted and without repeats. */
function graphIdsIn(body: ResolveResponseBody): string[] {
  const stamps = [
    ...withRole(body, "migration-source").map((n) => n.attributes?.installDate),
    ...ofType(body, "service").map((n) => n.attributes?.operatingStatus),
  ];
  return [...new Set(stamps.map((s) => String(s).replace(/^graph /, "")))].sort();
}

/** Every metrics.current reading is dated with this data date. */
function assertReadingsDated(body: ResolveResponseBody, dataAsOf: string | undefined): void {
  for (const node of allNodes(body)) {
    const observedAt = node.metrics?.current?.observedAt;
    if (observedAt === undefined) continue;
    assert.ok(String(observedAt).startsWith(String(dataAsOf)), `${node.resourceId} observedAt ${observedAt} is the data date ${dataAsOf}`);
  }
}

/** One fake Episteme holding both the SPE site and the ASR 9010 site, so two real pairs can be in flight at once. */
function twoSites(): FakeApi {
  const api = new FakeApi();
  speSite(api);
  lpeSite(api);
  return api;
}

// ---------------------------------------------------------------------------------------------------------------

describe("CR-002: one graph version per answer", () => {
  it("replies that all carry one graph version: one build, no rebuild, and the answer from that graph", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.stamp = stampGraph;
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-0" })));
      assert.equal(body.status, "ok");
      assert.equal(body.kpVersion?.version, G1.dataAsOf);
      assert.deepEqual(graphIdsIn(body), [G1.id]);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 1, "one build");
    } finally {
      await s.close();
    }
  });

  it("the graph reloads mid-build with a new data date: the adapter builds once more and answers wholly from the new graph", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.stamp = stampGraph;
    api.reloadDuringNextBuilds(G2); // build 1: device lookups (and /freshness) read G1, every graph read after them G2
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-1" })));
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.equal(body.kpVersion?.version, G2.dataAsOf, "kpVersion.version is the data date of the graph every fact came from");
      assert.deepEqual(graphIdsIn(body), [G2.id], "every old box and service comes from the second build's graph");
      assertReadingsDated(body, G2.dataAsOf);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "one build, then exactly one rebuild");
    } finally {
      await s.close();
    }
  });

  it("a same-day reload mid-build (new graph id, same data date) also makes it build once more", async () => {
    const { api } = speSite();
    api.reload(G2);
    api.stamp = stampGraph;
    api.reloadDuringNextBuilds(G3);
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-2" })));
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.deepEqual(graphIdsIn(body), [G3.id], "the graph id decides consistency, not the data date: every fact from G3");
      assert.equal(body.kpVersion?.version, G3.dataAsOf);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "one build, then exactly one rebuild");
    } finally {
      await s.close();
    }
  });

  it("the graph reloads again during the rebuild: unavailable, nothing cached, and the next cached-ok request builds again", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.stamp = stampGraph;
    api.reloadDuringNextBuilds(G2, G3); // build 1 mixes G1 and G2, the rebuild mixes G2 and G3
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-3" })));
      assert.equal(first.status, "unavailable", `a second mixed build is answered unavailable; got ${first.status}`);
      assert.equal(first.knowledge, undefined, "an unavailable answer carries no knowledge");
      assert.equal(first.kpVersion, undefined, "an unavailable answer claims no KP version");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "one build and one rebuild, no more");

      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-4" }));
      const next = okBody(reply);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 3, "nothing was cached: the next cached-ok request builds again");
      assert.equal(reply.headers["x-cache"], "MISS");
      assert.equal(next.status, "ok");
      assert.deepEqual(graphIdsIn(next), [G3.id]);
    } finally {
      await s.close();
    }
  });

  it("every reply names one graph but none carries dataAsOf: unavailable, /freshness never called, nothing cached", async () => {
    const { api } = speSite();
    /** One graph load whose version carries no data date. */
    const undated: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-00000000120c", loadedAt: "2026-12-05T15:00:00Z", dataAsOf: undefined };
    api.reload(undated);
    api.stamp = stampGraph;
    // /freshness would still report a date, not tied to that graph: taking it would mislabel the answer's KP version
    const freshness = api.dataAsOf.bind(api);
    api.dataAsOf = async (options) => {
      await freshness(options);
      return "2026-12-05";
    };
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-5" })));
      assert.equal(first.status, "unavailable", `a graph version with no dataAsOf is unconfirmed; got ${first.status}`);
      assert.equal(first.knowledge, undefined, "an unavailable answer carries no knowledge");
      assert.equal(first.kpVersion, undefined, "an unavailable answer claims no KP version");
      assert.equal(api.countCalls("asOf"), 0, `/freshness is never called; calls: ${JSON.stringify(api.calls.filter((c) => c === "asOf"))}`);
      const builds = api.countCalls(`device:${SPE[0]}`);
      assert.ok(builds >= 1, "the build ran");

      api.reload(G2); // a dated graph is loaded, so a new build can answer
      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-graph-6" }));
      const next = okBody(reply);
      assert.equal(api.countCalls(`device:${SPE[0]}`), builds + 1, "nothing was cached: the next cached-ok request builds again");
      assert.equal(reply.headers["x-cache"], "MISS");
      assert.equal(next.status, "ok", `status; issues: ${JSON.stringify(next.issues)}`);
      assert.equal(next.kpVersion?.version, G2.dataAsOf, "kpVersion.version is the graph's own data date");
      assert.deepEqual(graphIdsIn(next), [G2.id]);
      assert.equal(api.countCalls("asOf"), 0, "/freshness is still never called");
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("CR-001: fresh-required never joins an older build", () => {
  it("a fresh-required request while a build for the same pair is in flight starts its own build and gets the newer KP version", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.holding = true; // the first build's calls are held until released
    const s = await startAdapter({ api, now: () => NOW });
    let older: Promise<Reply> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-inflight-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight, held at its device lookups");
      api.holding = false; // calls from now on answer at once; the first build's stay held
      api.reload(G2); // the data changes between the two builds

      const fresh = await withDeadline(
        postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-inflight-2" })),
        1_500,
      );
      assert.notEqual(fresh, TIMED_OUT, "the fresh-required request waited for the older in-flight build instead of starting its own");
      const body = okBody(fresh as Reply);
      assert.equal(body.status, "ok");
      assert.equal(body.kpVersion?.version, G2.dataAsOf, "the fresh caller gets the newer kpVersion.version");
      const lookups = api.log.filter((r) => r.call === `device:${SPE[0]}`);
      assert.deepEqual(
        lookups.map((r) => r.graphId),
        [G1.id, G2.id],
        "a second, separate sequence of Episteme calls, made after the fresh request arrived",
      );

      api.release();
      assert.equal(okBody(await older).status, "ok", "the older request is still answered");
    } finally {
      api.holding = false;
      api.release();
      await older?.catch(() => undefined);
      await s.close();
    }
  });

  it("a cached-ok request while a build for the same pair is in flight still shares that build", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW });
    let first: Promise<Reply> | undefined;
    let second: Promise<Reply> | undefined;
    try {
      first = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-share-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight");
      api.holding = false;
      second = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-share-2" }));
      await delay(50);
      api.release();
      const [a, b] = [okBody(await first), okBody(await second)];
      assert.deepEqual([a.status, b.status], ["ok", "ok"]);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 1, "one build for both callers");
    } finally {
      api.holding = false;
      api.release();
      await first?.catch(() => undefined);
      await second?.catch(() => undefined);
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("CR-003 and round 4: the budget answers the caller, the build's lifetime aborts it, and builds in flight are capped", () => {
  // Round 4 (owner decision, slow pairs): the budget no longer aborts the build; the build carries on in the background
  // and is aborted only at buildLifetimeMs. The first, second and last two tests here were changed for that.

  it("once the budget runs out the caller is answered unavailable; the build's held calls are aborted at its lifetime, not before", async () => {
    const { api } = speSite();
    api.holding = true; // Episteme never answers: only an abort ends a held call
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 600 });
    try {
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-budget-1" })));
      assertUnavailableCode(body, "still-resolving", "the build carries on past the budget"); // issue 24
      const held = api.log.filter((r) => r.held);
      assert.ok(held.length > 0, "the build's first calls were held");
      assert.deepEqual(
        held.filter((r) => !r.hadSignal).map((r) => r.call),
        [],
        "every Episteme call of the build carries an AbortSignal (the last argument, { signal })",
      );
      await delay(150); // past the budget, well before the lifetime
      assert.deepEqual(
        held.filter((r) => r.aborted).map((r) => r.call),
        [],
        "the budget does not abort the build: its held calls are still waiting after the caller was answered",
      );
      assert.ok(
        await waitFor(() => api.heldCount === 0, 3_000),
        `held calls still waiting after the build's lifetime: ${JSON.stringify(api.log.filter((r) => r.held && !r.aborted).map((r) => r.call))}`,
      );
      assert.ok(held.every((r) => r.aborted), "every held call ended by its abort");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("once the build's lifetime runs out, no further Episteme call starts", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 300 });
    try {
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-budget-2" })));
      assertUnavailableCode(body, "still-resolving", "the build carries on past the budget"); // issue 24
      assert.ok(await waitFor(() => api.heldCount === 0, 3_000), "the build is aborted at its lifetime");
      const before = api.calls.length;
      api.holding = false;
      api.release();
      await delay(100);
      assert.deepEqual(api.calls.slice(before), [], "Episteme calls started after the build's lifetime ran out");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("beyond maxBuilds a new pair is answered unavailable at once, with no Episteme call", async () => {
    const api = twoSites();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 5_000, maxBuilds: 1 });
    let first: Promise<Reply> | undefined;
    try {
      first = postResolve(s.base, resolveRequest(SPE, { requestId: "req-cap-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first pair's build is in flight");
      api.holding = false;
      const before = api.calls.length;

      const reply = await withDeadline(postResolve(s.base, resolveRequest(ASR, { requestId: "req-cap-2" })), 1_000);
      assert.notEqual(reply, TIMED_OUT, "a pair over the cap waited instead of being answered at once");
      const body = okBody(reply as Reply);
      assert.equal(body.status, "unavailable", `a second distinct pair beyond maxBuilds 1 is unavailable at once; got ${body.status}`);
      assertUnavailableCode(body, "kp-unavailable", "the build-limit refusal: the adapter's own limit, not an outage"); // issue 24
      assert.deepEqual(api.calls.slice(before), [], "a pair over the cap never reaches Episteme");
    } finally {
      api.holding = false;
      api.release();
      await first?.catch(() => undefined);
      await s.close();
    }
  });

  it("under maxBuilds a second distinct pair is built while the first is in flight", async () => {
    const api = twoSites();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 5_000, maxBuilds: 2 });
    let first: Promise<Reply> | undefined;
    try {
      first = postResolve(s.base, resolveRequest(SPE, { requestId: "req-under-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first pair's build is in flight");
      api.holding = false;
      const body = okBody(await postResolve(s.base, resolveRequest(ASR, { requestId: "req-under-2" })));
      assert.equal(body.status, "ok");
      assert.equal(api.countCalls(`device:${ASR[0]}`), 1, "the second pair reached Episteme");
      api.release();
      assert.equal(okBody(await first).status, "ok");
    } finally {
      api.holding = false;
      api.release();
      await first?.catch(() => undefined);
      await s.close();
    }
  });

  it("under a sustained slow upstream every build is aborted at its lifetime, so nothing stays queued", async () => {
    const api = twoSites();
    api.holding = true; // Episteme never answers
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 500, maxBuilds: 2 });
    try {
      const pairs = [SPE, ASR, ["S9AA-SPE-301", "S9AA-SPE-302"], ["S9BB-SPE-301", "S9BB-SPE-302"], ["S9CC-SPE-301", "S9CC-SPE-302"]];
      const replies = await Promise.all(
        pairs.map((boxes, i) => postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: `req-slow-${i}` }))),
      );
      assert.deepEqual(
        replies.map((r) => okBody(r).status),
        pairs.map(() => "unavailable"),
      );
      // issue 24: two pairs hold a build slot and wait on it past the budget; the other three are refused at the limit
      assert.deepEqual(
        replies.map((r) => String(okBody(r).issues?.[0]?.code)).sort(),
        ["kp-unavailable", "kp-unavailable", "kp-unavailable", "still-resolving", "still-resolving"],
        "a caller waiting on a build is told to retry; a caller refused at maxBuilds is not",
      );
      assert.ok(
        await waitFor(() => api.heldCount === 0, 3_000),
        `${api.heldCount} Episteme calls of timed-out builds are still waiting after their lifetime: ${JSON.stringify(api.log.filter((r) => r.held && !r.aborted).map((r) => r.call))}`,
      );
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("once the slow upstream recovers, requests succeed again: the stuck builds are aborted at their lifetime and free their slots", async () => {
    const api = twoSites();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 400, maxBuilds: 2 });
    try {
      const slow = await Promise.all(
        [SPE, ASR].map((boxes, i) => postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: `req-rec-${i}` }))),
      );
      assert.deepEqual(slow.map((r) => okBody(r).status), ["unavailable", "unavailable"]);
      for (const r of slow) assertUnavailableCode(okBody(r), "still-resolving", "both builds carry on past the budget"); // issue 24

      api.holding = false; // Episteme answers again; calls held before stay held until their build's lifetime aborts them
      assert.ok(await waitFor(() => api.heldCount === 0, 3_000), "the stuck builds are aborted at their lifetime");
      const after = await Promise.all(
        [SPE, ASR].map((boxes, i) => postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: `req-rec-${i + 2}` }))),
      );
      assert.deepEqual(
        after.map((r) => okBody(r).status),
        ["ok", "ok"],
        "after recovery both pairs are answered ok, not held up by the builds that timed out",
      );
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

/** True once the fake has had no held call and no new call for 50 ms; false if that has not happened within `ms`. */
async function quiet(api: FakeApi, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  let seen = -1;
  while (Date.now() < until) {
    const count = api.calls.length;
    if (count === seen && api.heldCount === 0) return true;
    seen = count;
    await delay(50);
  }
  return false;
}

/** The pending request, with a flag that turns true once it settles. */
function tracked(reply: Promise<Reply>): { reply: Promise<Reply>; settled: () => boolean } {
  let done = false;
  const settle = () => {
    done = true;
  };
  reply.then(settle, settle);
  return { reply, settled: () => done };
}

describe("round 4, item 1: a build carries on in the background after the budget, and its consistent result fills the cache", () => {
  it("the caller is answered unavailable at once; the build carries on, and the next cached-ok request is answered ok from the cache with no Episteme call", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000 });
    try {
      const timedOut = await withDeadline(postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-bg-1" })), 1_000);
      assert.notEqual(timedOut, TIMED_OUT, "the caller is answered as soon as its budget runs out");
      assertUnavailableCode(okBody(timedOut as Reply), "still-resolving", "the caller is told the build carries on"); // issue 24

      api.holding = false;
      api.release(); // Episteme now answers the build's held calls
      assert.ok(await quiet(api), "the background build has finished");
      assert.deepEqual(api.log.filter((r) => r.aborted).map((r) => r.call), [], "the budget did not abort the build");
      assert.ok(api.countCalls("walk:") > 0, `the build carried on past the budget to its graph reads; calls: ${JSON.stringify(api.calls)}`);

      const before = api.calls.length;
      const request = resolveRequest(SPE, { mode: "cached-ok", requestId: "req-bg-2", correlationId: "corr-bg-2" });
      const reply = await postResolve(s.base, request);
      const body = okBody(reply);
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.deepEqual(api.calls.slice(before), [], "answered from the cache the background build filled: no Episteme call");
      assert.equal(reply.headers["x-cache"], "HIT");
      assert.deepEqual(echoOf(body), echoOf(request), "the new request's identity is echoed");
      assert.equal(body.kpVersion?.version, DEFAULT_GRAPH.dataAsOf);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a cached-ok request that arrives while the background build is still running joins it and gets its answer", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 300, buildLifetimeMs: 5_000 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-join-1" }))), "still-resolving", "attempt 1");
      api.holding = false; // new calls answer at once; the background build's stay held

      const joiner = tracked(postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-join-2" })));
      await delay(50);
      assert.equal(joiner.settled(), false, `the later request waits for the background build; calls: ${JSON.stringify(api.calls)}`);
      api.release();
      const body = okBody(await joiner.reply);
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.equal(body.requestId, "req-join-2");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 1, "one build for both requests: the later one joined the background build");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a cached-ok request that joins a background build waits at most its own budget, and that does not abort the build either", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-wait-1" }))), "still-resolving", "attempt 1");
      api.holding = false;
      const before = api.calls.length;

      const reply = await withDeadline(postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-wait-2" })), 2_000);
      assert.notEqual(reply, TIMED_OUT, "the joining request waited past its own budget");
      const body = okBody(reply as Reply);
      assert.equal(body.status, "unavailable", `the build it joined is still held, so its budget runs out; got ${body.status}`);
      assertUnavailableCode(body, "still-resolving", "a joiner waiting on the build when its own budget runs out"); // issue 24
      assert.deepEqual(api.calls.slice(before), [], "the joining request made no Episteme call of its own");
      assert.deepEqual(api.log.filter((r) => r.aborted).map((r) => r.call), [], "the build is still running");

      api.release();
      assert.ok(await quiet(api), "the background build has finished");
      const after = api.calls.length;
      const cached = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-wait-3" })));
      assert.equal(cached.status, "ok");
      assert.deepEqual(api.calls.slice(after), [], "answered from the cache the background build filled");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a background build that ends mixed (two reloads) caches nothing: the next cached-ok request builds again", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.stamp = stampGraph;
    api.reloadDuringNextBuilds(G2, G3); // the build mixes G1 and G2, its rebuild G2 and G3
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-mix-1" }))), "still-resolving", "attempt 1");
      api.holding = false;
      api.release();
      assert.ok(await quiet(api), "the background build has finished");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "the background build ran on: one build and one rebuild, both mixed");

      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-mix-2" }));
      const body = okBody(reply);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 3, "nothing was cached: the next cached-ok request builds again");
      assert.equal(reply.headers["x-cache"], "MISS");
      assert.equal(body.status, "ok");
      assert.deepEqual(graphIdsIn(body), [G3.id]);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a background build that fails caches nothing: the next cached-ok request builds again", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-fail-1" }))), "still-resolving", "attempt 1");
      api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."), "nb:"); // the build's graph reads fail
      api.holding = false;
      api.release();
      assert.ok(await quiet(api), "the background build has finished");
      assert.ok(api.countCalls("nb:") > 0, `the background build ran on to its graph reads, which failed; calls: ${JSON.stringify(api.calls)}`);

      api.recover();
      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-fail-2" }));
      assert.equal(okBody(reply).status, "ok");
      assert.equal(reply.headers["x-cache"], "MISS");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "nothing was cached: the next cached-ok request builds again");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a background build that ends unconfirmed (its graph has no data date) caches nothing: the next cached-ok request builds again", async () => {
    const { api } = speSite();
    api.reload({ id: "35c0cd7b-6a0e-4d4f-9c1a-00000000120d", loadedAt: "2026-12-05T15:30:00Z", dataAsOf: undefined });
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-undated-1" }))), "still-resolving", "attempt 1");
      api.holding = false;
      api.release();
      assert.ok(await quiet(api), "the background build has finished");
      assert.ok(api.countCalls("walk:") > 0, `the background build ran to its end; calls: ${JSON.stringify(api.calls)}`);

      api.reload(G2);
      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-undated-2" }));
      const body = okBody(reply);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "nothing was cached: the next cached-ok request builds again");
      assert.equal(reply.headers["x-cache"], "MISS");
      assert.equal(body.status, "ok");
      assert.equal(body.kpVersion?.version, G2.dataAsOf);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("round 4, item 2: a background build stays bounded by maxBuilds and its lifetime", () => {
  it("a build carrying on in the background still counts against maxBuilds; once it finishes, its slot is free", async () => {
    const api = twoSites();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000, maxBuilds: 1 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-bgcap-1" }))), "still-resolving", "the first pair's caller");
      api.holding = false;
      const before = api.calls.length;

      const reply = await withDeadline(postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-bgcap-2" })), 1_000);
      assert.notEqual(reply, TIMED_OUT, "a pair over the cap waited instead of being answered at once");
      const body = okBody(reply as Reply);
      assert.equal(body.status, "unavailable", `the background build holds the only slot, so a new pair is unavailable at once; got ${body.status}`);
      assertUnavailableCode(body, "kp-unavailable", "the build-limit refusal: the adapter's own limit"); // issue 24
      assert.deepEqual(api.calls.slice(before), [], "a pair over the cap never reaches Episteme");

      api.release();
      assert.ok(await quiet(api), "the background build has finished");
      const next = okBody(await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-bgcap-3" })));
      assert.equal(next.status, "ok", "the finished build freed its slot");
      assert.equal(api.countCalls(`device:${ASR[0]}`), 1);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a background build is aborted at its lifetime, frees its slot and caches nothing", async () => {
    const api = twoSites();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 400, maxBuilds: 1 });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-life-1" }))), "still-resolving", "the first pair's caller");
      api.holding = false;
      const before = api.calls.length;
      const refused = okBody(await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-life-2" })));
      assert.equal(refused.status, "unavailable", `before its lifetime the background build holds the only slot; got ${refused.status}`);
      assertUnavailableCode(refused, "kp-unavailable", "the build-limit refusal: the adapter's own limit"); // issue 24
      assert.deepEqual(api.calls.slice(before), [], "a pair over the cap never reaches Episteme");

      assert.ok(await waitFor(() => api.heldCount === 0, 3_000), "the background build is aborted at its lifetime");
      assert.ok(api.log.filter((r) => r.held).every((r) => r.aborted), "every held call of it ended by its abort");
      const asr = okBody(await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-life-3" })));
      assert.equal(asr.status, "ok", "the aborted build freed its slot");
      const spe = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-life-4" }));
      assert.equal(okBody(spe).status, "ok");
      assert.equal(spe.headers["x-cache"], "MISS", "the aborted build cached nothing");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "the pair is built again");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("round 4, item 3: fresh-required reuses only what one probe shows is current (contract section 10, CR-001)", () => {
  /** The probe: one first-box lookup, the call every build starts with. */
  const isProbe = (calls: readonly string[]) => calls.length === 1 && SPE.some((box) => calls[0] === `device:${box}`);

  it("the graph is unchanged since the cached answer: answered from the cache after exactly one probe call and no other call", async () => {
    const { api } = speSite();
    api.reload(G1);
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-probe-1" })));
      assert.equal(first.status, "ok");
      const before = api.calls.length;

      const request = resolveRequest(SPE, { mode: "fresh-required", requestId: "req-probe-2", correlationId: "corr-probe-2" });
      const reply = await postResolve(s.base, request);
      const body = okBody(reply);
      const calls = api.calls.slice(before);
      assert.ok(isProbe(calls), `one probe call (a first-box lookup) and nothing else, made after the request arrived; calls: ${JSON.stringify(calls)}`);
      assert.equal(body.status, "ok");
      assert.equal(reply.headers["x-cache"], "HIT", "answered from the cache");
      assert.deepEqual(echoOf(body), echoOf(request), "the fresh request's identity is echoed");
      assert.equal(body.kpVersion?.version, G1.dataAsOf);
      assert.deepEqual(body.knowledge?.resources, first.knowledge?.resources);
    } finally {
      await s.close();
    }
  });

  it("the graph changed since the cached answer: the probe sees another id, so a full new build from the new graph", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.stamp = stampGraph;
    const s = await startAdapter({ api, now: () => NOW });
    try {
      assert.equal(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-probe-3" }))).status, "ok");
      const firstCalls = [...api.calls];
      api.reload(G2);

      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-probe-4" }));
      const body = okBody(reply);
      assert.equal(body.status, "ok");
      assert.equal(reply.headers["x-cache"], "MISS");
      assert.equal(body.kpVersion?.version, G2.dataAsOf);
      assert.deepEqual(graphIdsIn(body), [G2.id], "every fact from the new graph");
      assert.deepEqual(
        [...api.calls.slice(firstCalls.length)].sort(),
        [...firstCalls].sort(),
        "the same calls as a full build: the probe is the build's own first-box lookup",
      );
    } finally {
      await s.close();
    }
  });

  it("an in-flight build whose graph id is known and the same: the fresh request joins it after one probe call", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer, naming G1; the graph reads after them are held
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 2_000 });
    let older: Promise<Reply> | undefined;
    let fresh: ReturnType<typeof tracked> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-known-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight past its lookups");
      api.holdWhen = undefined;
      const before = api.calls.length;

      fresh = tracked(postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-known-2" })));
      assert.ok(await waitFor(() => api.calls.length > before, 1_000), "the fresh request made its probe");
      await delay(50);
      const calls = api.calls.slice(before);
      assert.ok(isProbe(calls), `one probe call and nothing else: the fresh request joined the build whose graph its probe confirmed; calls: ${JSON.stringify(calls)}`);
      assert.equal(fresh.settled(), false, "the fresh request waits for the build it joined");

      api.release();
      const [a, b] = [okBody(await older), okBody(await fresh.reply)];
      assert.deepEqual([a.status, b.status], ["ok", "ok"]);
      assert.equal(b.requestId, "req-known-2");
      assert.equal(b.kpVersion?.version, G1.dataAsOf);
      assert.equal(api.countCalls(`device:${SPE[1]}`) + api.countCalls(`device:${SPE[0]}`), 3, "two lookups of one build and one probe");
    } finally {
      api.holdWhen = undefined;
      api.release();
      await older?.catch(() => undefined);
      await fresh?.reply.catch(() => undefined);
      await s.close();
    }
  });

  it("an in-flight build whose graph id is known but differs: the fresh request starts its own build", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.stamp = stampGraph;
    api.holdWhen = (call) => !call.startsWith("device:");
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 2_000 });
    let older: Promise<Reply> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-other-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight past its lookups, which named G1");
      api.holdWhen = undefined;
      api.reload(G2);

      const fresh = await withDeadline(postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-other-2" })), 1_500);
      assert.notEqual(fresh, TIMED_OUT, "the fresh request waited for an in-flight build of another graph instead of starting its own");
      const body = okBody(fresh as Reply);
      assert.equal(body.status, "ok");
      assert.equal(body.kpVersion?.version, G2.dataAsOf);
      assert.deepEqual(graphIdsIn(body), [G2.id]);
      assert.deepEqual(
        api.log.filter((r) => r.call === `device:${SPE[0]}`).map((r) => r.graphId),
        [G1.id, G2.id],
        "the fresh request's own build, whose first lookup is its probe",
      );
      api.release();
      assert.equal((await older).status, 200, "the older request is still answered");
    } finally {
      api.holdWhen = undefined;
      api.release();
      await older?.catch(() => undefined);
      await s.close();
    }
  });

  it("an in-flight build whose graph id is not known yet: the fresh request starts its own build, even on the same graph", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.holding = true; // the first build's lookups are held, so no reply has named its graph yet
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 2_000 });
    let older: Promise<Reply> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-unknown-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is held at its lookups");
      api.holding = false;

      const fresh = await withDeadline(postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-unknown-2" })), 1_500);
      assert.notEqual(fresh, TIMED_OUT, "the fresh request waited for an in-flight build whose graph was not known instead of starting its own");
      const body = okBody(fresh as Reply);
      assert.equal(body.status, "ok");
      assert.equal(body.kpVersion?.version, G1.dataAsOf);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "the fresh request's own build, whose first lookup is its probe");
      api.release();
      assert.equal(okBody(await older).status, "ok");
    } finally {
      api.holding = false;
      api.release();
      await older?.catch(() => undefined);
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 5 (pass-3 triage). CR-002: a graph version with no data date is unconfirmed, so the answer is `unavailable`
// whatever the facts would say, and an undated probe confirms nothing. CR-010: a fresh-required probe takes a build
// slot, so a burst against one pair is bounded, and the client's limiter queue has a hard bound (maxQueued).
// ---------------------------------------------------------------------------------------------------------------

/** One graph load whose version carries no data date. */
const UNDATED: GraphVersion = { id: "35c0cd7b-6a0e-4d4f-9c1a-00000000120d", loadedAt: "2026-12-05T15:10:00Z", dataAsOf: undefined };
/** G1's own load id, in a reply whose version carries no data date. */
const G1_UNDATED: GraphVersion = { ...G1, dataAsOf: undefined };
/** The `unavailable` issue for an unconfirmed graph (reason `graph`). */
const GRAPH_REASON = /one dated graph version/;
/** The `unavailable` issue for an adapter at its limit (reason `busy`). */
const BUSY_REASON = /try again shortly/;
/** The `unavailable` issue for no answer within the budget when nothing carries on for the request (reason `timeout`). */
const TIMEOUT_REASON = /did not answer within the time budget/;
/** Issue 24: the fixed texts of the two new issue codes (design note, section 2). */
const STILL_RESOLVING_TEXT = /^The answer is still being built; try again in a few seconds\.$/;
const KP_FAILED_TEXT = /^The knowledge plane is unavailable: its calls still failed after the adapter's retries\.$/;

/** An in-memory Episteme whose replies name the graph version `versionFor` picks for each call, when it picks one. */
class PerCallVersionApi extends FakeApi {
  versionFor: ((call: string) => GraphVersion | undefined) | undefined;

  override async findDeviceByName(name: string, options?: CallOptions): Promise<Thing | undefined> {
    this.pick(`device:${name}`);
    return super.findDeviceByName(name, options);
  }

  override async neighbours(kpId: string, filter: NeighbourFilter, options?: CallOptions): Promise<Thing[]> {
    this.pick(`nb:${kpId}:${filter.class}`);
    return super.neighbours(kpId, filter, options);
  }

  override async walk(kpId: string, filter: WalkFilter, options?: CallOptions): Promise<Walk> {
    this.pick(`walk:${kpId}:${filter.class}:${filter.depth}`);
    return super.walk(kpId, filter, options);
  }

  override async dataAsOf(options?: CallOptions): Promise<string | undefined> {
    this.pick("asOf");
    return super.dataAsOf(options);
  }

  /** The reply reads `this.graph` before its first await, so setting it here stamps this call's reply only. */
  private pick(call: string): void {
    const version = this.versionFor?.(call);
    if (version) this.graph = version;
  }
}

/**
 * The SPE site, every reply naming dated G1 except one: after `probeNext(version)`, the next first-box lookup, which is
 * a fresh-required request's probe, names `version` instead. Every reply before and after it names dated G1.
 */
function g1ExceptNextProbe(): { api: PerCallVersionApi; probeNext: (version: GraphVersion) => void } {
  const api = new PerCallVersionApi();
  speSite(api);
  let next: GraphVersion | undefined;
  api.versionFor = (call) => {
    if (call !== `device:${SPE[0]}` || next === undefined) return G1;
    const version = next;
    next = undefined;
    return version;
  };
  return { api, probeNext: (version) => void (next = version) };
}

/**
 * An `unavailable` answer with this reason text and exactly one issue, whose code is `code`: `kp-unavailable` by default
 * (issue 24: Episteme failed in any other way, the graph could not be confirmed, a limit, a probe cut off by the budget),
 * or `still-resolving` when the budget ran out while the build carries on.
 */
function assertUnavailable(body: ResolveResponseBody, reason: RegExp, label: string, code = "kp-unavailable"): void {
  assert.equal(body.status, "unavailable", `${label}; got ${body.status}, issues ${JSON.stringify(body.issues)}`);
  assert.equal(body.knowledge, undefined, `${label}: an unavailable answer carries no knowledge`);
  assert.equal(body.kpVersion, undefined, `${label}: an unavailable answer claims no KP version`);
  assert.deepEqual((body.issues ?? []).map((issue) => issue.code), [code], `${label}: the one issue code`);
  assert.match(String(body.issues?.[0]?.message), reason, `${label}: the unavailable reason`);
}

/** An `unavailable` answer whose one issue has this code (issue 24); the status-only checks of the budget tests add it. */
function assertUnavailableCode(body: ResolveResponseBody, code: string, label: string): void {
  assert.equal(body.status, "unavailable", `${label}; got ${body.status}, issues ${JSON.stringify(body.issues)}`);
  assert.deepEqual((body.issues ?? []).map((issue) => issue.code), [code], `${label}: the one issue code`);
}

describe("round 5, CR-002: an undated graph gives `unavailable` before any grounding outcome", () => {
  it("a box not found, every reply naming one undated graph: unavailable, not not-found, and nothing cached", async () => {
    const { api } = speSite();
    api.reload(UNDATED);
    const boxes = ["S3NR-SPE-201", "S3NR-SPE-299"]; // the second box is not in Episteme
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = okBody(await postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: "req-undated-nf-1" })));
      assertUnavailable(first, GRAPH_REASON, "an undated graph is unconfirmed, so not-found cannot be claimed");
      assert.equal(first.entities, undefined, "no grounding entities from an unconfirmed graph");
      const lookups = api.countCalls("device:S3NR-SPE-299");

      api.reload(G2); // a dated graph: the grounding outcome can now be given
      const next = okBody(await postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: "req-undated-nf-2" })));
      assert.equal(next.status, "not-found", `from a dated graph the box is not-found; got ${next.status}`);
      assert.equal(api.countCalls("device:S3NR-SPE-299"), lookups + 1, "nothing was cached: the next request looked the box up again");
    } finally {
      await s.close();
    }
  });

  it("boxes at different sites, every reply naming one undated graph: unavailable, not needs-enrichment, and nothing cached", async () => {
    const api = twoSites();
    api.reload(UNDATED);
    const boxes = ["S3NR-SPE-201", "S1SO-E-701"]; // S3NR and S1SO
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = okBody(await postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: "req-undated-ne-1" })));
      assertUnavailable(first, GRAPH_REASON, "an undated graph is unconfirmed, so needs-enrichment cannot be claimed");
      assert.equal(first.entities, undefined, "no grounding entities from an unconfirmed graph");
      const lookups = api.countCalls(`device:${SPE[0]}`);

      api.reload(G2);
      const next = okBody(await postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: "req-undated-ne-2" })));
      assert.equal(next.status, "needs-enrichment", `from a dated graph the pair needs enrichment; got ${next.status}`);
      assert.equal(api.countCalls(`device:${SPE[0]}`), lookups + 1, "nothing was cached: the next request built again");
    } finally {
      await s.close();
    }
  });
});

describe("round 5, CR-002: an undated probe confirms nothing (contract section 10)", () => {
  it("a cached answer from dated G1, then a fresh-required probe naming G1's id with no dataAsOf: no reuse; it builds, and the build answers unavailable", async () => {
    const { api } = speSite();
    api.reload(G1);
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const first = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-undated-probe-1" })));
      assert.equal(first.status, "ok");
      assert.equal(first.kpVersion?.version, G1.dataAsOf);
      api.reload(G1_UNDATED); // the same load id, but the replies now carry no data date
      const before = api.calls.length;

      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-undated-probe-2" }));
      const body = okBody(reply);
      assert.notEqual(reply.headers["x-cache"], "HIT", "an undated probe must not reuse the cached answer");
      assertUnavailable(body, GRAPH_REASON, "an undated probe cannot confirm the cached answer is current, and its own build sees an undated graph");
      const calls = api.calls.slice(before);
      assert.ok(calls.includes(`device:${SPE[1]}`), `the request built its own answer (its second-box lookup); calls: ${JSON.stringify(calls)}`);
    } finally {
      await s.close();
    }
  });

  it("an in-flight build whose graph id is known, then a fresh-required probe naming that id with no dataAsOf: it does not join; it builds its own, which answers unavailable", async () => {
    // only the probe's reply is undated: every other reply names dated G1, so the older build stays all dated G1
    const { api, probeNext } = g1ExceptNextProbe();
    api.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer, naming dated G1; the graph reads are held
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 2_000 });
    let older: Promise<Reply> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-undated-join-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight past its lookups, which named G1");
      api.holdWhen = undefined;
      probeNext(G1_UNDATED); // the fresh request's probe names G1's load id with no data date
      const before = api.calls.length;

      const fresh = await withDeadline(
        postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-undated-join-2" })),
        1_500,
      );
      assert.notEqual(fresh, TIMED_OUT, "the fresh request joined an in-flight build on an undated probe instead of building its own");
      assertUnavailable(okBody(fresh as Reply), GRAPH_REASON, "an undated probe joins nothing, and its own build's first reply is undated");
      const calls = api.calls.slice(before);
      assert.ok(calls.includes(`device:${SPE[1]}`), `the request built its own answer (its second-box lookup); calls: ${JSON.stringify(calls)}`);

      api.release();
      const a = okBody(await older);
      assert.equal(a.status, "ok", `the older request, all from dated G1, is still answered; issues ${JSON.stringify(a.issues)}`);
      assert.equal(a.kpVersion?.version, G1.dataAsOf, "the older answer is dated with G1's data date");
    } finally {
      api.holdWhen = undefined;
      api.release();
      await older?.catch(() => undefined);
      await s.close();
    }
  });
});

/** A pending request: whether it has settled, and how long it took from being sent. */
function timed(reply: Promise<Reply>): { reply: Promise<Reply>; settled: () => boolean; elapsedMs: () => number } {
  const sent = Date.now();
  let ended: number | undefined;
  const end = () => {
    ended = Date.now();
  };
  reply.then(end, end);
  return { reply, settled: () => ended !== undefined, elapsedMs: () => (ended ?? Date.now()) - sent };
}

describe("round 5, CR-010: a burst of fresh-required probes is bounded by the build slots (blocked upstream)", () => {
  const MAX_BUILDS = 2;
  const N = 50;
  const BUDGET_MS = 2_000;
  const LIFETIME_MS = 2_500;
  /** "Quickly": well within the caller's budget. */
  const QUICK_MS = 800;

  /**
   * Sends N fresh-required requests for the SPE pair at once while Episteme answers nothing, and checks the bound on
   * first-box lookups (each probe, or each build, starts with exactly one), the quick busy answers, the cancellation
   * of the admitted work and the recovery.
   */
  async function burst(api: FakeApi, s: { base: string }, freeSlots: number, label: string): Promise<void> {
    const before = api.log.length;
    const replies = Array.from({ length: N }, (_, i) =>
      timed(postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: `req-${label}-${i}` }))),
    );
    const excess = N - freeSlots;
    await waitFor(() => replies.filter((r) => r.settled()).length >= excess, QUICK_MS);

    const probes = api.log.slice(before).filter((r) => r.call === `device:${SPE[0]}`).length;
    assert.ok(
      probes <= freeSlots,
      `${label}: a probe takes a build slot, so at most ${freeSlots} probe call(s) start or queue against Episteme (maxBuilds ${MAX_BUILDS}); got ${probes} for ${N} requests`,
    );
    const quick = replies.filter((r) => r.settled());
    assert.ok(
      quick.length >= excess,
      `${label}: the ${excess} requests beyond the free slots are answered within ${QUICK_MS} ms (budget ${BUDGET_MS} ms); ${quick.length} were`,
    );
    for (const r of quick) {
      assert.ok(r.elapsedMs() < QUICK_MS, `${label}: an excess request took ${r.elapsedMs()} ms`);
      assertUnavailable(okBody(await r.reply), BUSY_REASON, `${label}: an excess request is refused as busy`);
    }

    assert.ok(
      await waitFor(() => api.heldCount === 0, LIFETIME_MS + 1_500),
      `${label}: admitted work still waiting after the budget and lifetime: ${JSON.stringify(api.log.filter((r) => r.held && !r.aborted).map((r) => r.call))}`,
    );
    assert.ok(api.log.filter((r) => r.held).every((r) => r.aborted), `${label}: every held call ended by its abort`);
    const statuses = (await Promise.all(replies.map((r) => r.reply))).map((r) => okBody(r).status);
    assert.deepEqual(statuses, replies.map(() => "unavailable"), `${label}: with Episteme blocked, every request is answered unavailable`);
    // issue 24: a probe cut off by the budget (row 9) and a request refused at the build limit are both kp-unavailable
    const codes = (await Promise.all(replies.map((r) => r.reply))).map((r) => String(okBody(r).issues?.[0]?.code));
    assert.deepEqual(codes, replies.map(() => "kp-unavailable"), `${label}: no probe cut off by the budget, and no refusal, tells the caller to retry`);

    api.holding = false;
    api.release();
    const next = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: `req-${label}-next` })));
    assert.equal(next.status, "ok", `${label}: after the upstream recovers the next request succeeds; issues ${JSON.stringify(next.issues)}`);
  }

  it("a cached entry for the pair: at most maxBuilds probes, the excess answered busy at once, the rest cancelled, then recovery", async () => {
    const { api } = speSite();
    api.reload(G1);
    const s = await startAdapter({ api, now: () => NOW, budgetMs: BUDGET_MS, buildLifetimeMs: LIFETIME_MS, maxBuilds: MAX_BUILDS });
    try {
      assert.equal(okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-burst-c-0" }))).status, "ok");
      api.holding = true; // Episteme answers nothing from now on
      await burst(api, s, MAX_BUILDS, "burst-cached");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a build for the pair in flight (one slot held): at most maxBuilds - 1 probes, the excess answered busy at once, the rest cancelled, then recovery", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: BUDGET_MS, buildLifetimeMs: LIFETIME_MS, maxBuilds: MAX_BUILDS });
    let older: Promise<Reply> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-burst-f-0" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight, held at its lookups");
      await burst(api, s, MAX_BUILDS - 1, "burst-inflight");
      assertUnavailableCode(okBody(await older), "still-resolving", "the first caller, waiting on its build, was answered at its budget"); // issue 24
    } finally {
      api.holding = false;
      api.release();
      await older?.catch(() => undefined);
      await s.close();
    }
  });
});

describe("round 5, CR-010: the Episteme client's waiting queue is bounded (EpistemeClient option maxQueued)", () => {
  it("a build whose call finds the queue full is refused as busy at once, and never reaches Episteme", async () => {
    const fetched: string[] = [];
    // Episteme never answers: a fetch ends only when its signal aborts
    const fetchImpl = ((input: URL | string, init?: RequestInit) => {
      fetched.push(String(input));
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    const api = new EpistemeClient({
      baseUrl: "https://episteme.example/api/v1/knowledge",
      ontologyId: "1000053",
      apiKey: "kpi_queue_test_key",
      maxConcurrent: 1,
      minIntervalMs: 0,
      timeoutMs: 60_000,
      fetchImpl,
      maxQueued: 1,
    });
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 2_000, buildLifetimeMs: 2_500, maxBuilds: 2 });
    let first: Promise<Reply> | undefined;
    try {
      // the first pair's build: lookup A runs (the one slot), lookup B waits (the one queue place)
      first = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-queue-1" }));
      assert.ok(await waitFor(() => fetched.length === 1, 2_000), "the first build's first lookup reached Episteme");
      await delay(50);

      // a second pair fits under maxBuilds, but its lookups find the client's queue full
      const second = await withDeadline(postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-queue-2" })), 800);
      assert.notEqual(second, TIMED_OUT, "a call beyond the client's queue bound waited instead of being refused at once");
      assertUnavailable(okBody(second as Reply), BUSY_REASON, "a full client queue is refused as busy");
      assert.equal(fetched.length, 1, `a refused call never reaches Episteme; fetched: ${JSON.stringify(fetched)}`);
    } finally {
      await first?.catch(() => undefined);
      await delay(600); // past the first build's lifetime, which aborts its held fetch
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 6 (pass-4 triage). CR-002: the date of every reply's graph version is checked, not only the first one's. One
// build's replies all name G1's load id, but their data dates differ: a dated reply then an undated one, an undated
// one then a dated one, or two different dates. Each is unconfirmed, so the answer is `unavailable` (reason `graph`,
// the "one dated graph version" text) on the success path and on both grounding paths, and nothing is cached.
// ---------------------------------------------------------------------------------------------------------------

/** G1's own load id, in a reply that carries a different data date from G1's. */
const G1_OTHER_DATE: GraphVersion = { ...G1, dataAsOf: "2026-12-05" };

interface MixedDates {
  name: string;
  /** The version of the build's first reply: the first box's lookup, made before any other call. */
  first: GraphVersion;
  /** The version of every later reply: same id as `first`, a different data date or none. */
  later: GraphVersion;
}

const MIXED_DATES: MixedDates[] = [
  { name: "a dated reply first, then an undated reply with the same id", first: G1, later: G1_UNDATED },
  { name: "an undated reply first, then a dated reply with the same id", first: G1_UNDATED, later: G1 },
  { name: "two replies with the same id and different data dates", first: G1, later: G1_OTHER_DATE },
];

interface BuildPath {
  name: string;
  boxes: [string, string];
  site: (api: PerCallVersionApi) => void;
  /** The status the pair gets once every reply names one dated graph. */
  consistent: "ok" | "not-found" | "needs-enrichment";
}

const PATHS: BuildPath[] = [
  { name: "success (a normal pair)", boxes: ["S3NR-SPE-201", "S3NR-SPE-202"], site: (api) => void speSite(api), consistent: "ok" },
  {
    name: "grounding (a box not found)",
    boxes: ["S3NR-SPE-201", "S3NR-SPE-299"], // the second box is not in Episteme
    site: (api) => void speSite(api),
    consistent: "not-found",
  },
  {
    name: "grounding (boxes at different sites)",
    boxes: ["S3NR-SPE-201", "S1SO-E-701"], // S3NR and S1SO
    site: (api) => {
      speSite(api);
      lpeSite(api);
    },
    consistent: "needs-enrichment",
  },
];

describe("round 6, CR-002: every reply's graph version is dated and agrees", () => {
  let n = 0;
  for (const dates of MIXED_DATES) {
    for (const path of PATHS) {
      it(`${path.name}, ${dates.name}: unavailable, no knowledge or entities, and nothing cached`, async () => {
        const api = new PerCallVersionApi();
        path.site(api);
        const [boxA, boxB] = path.boxes;
        api.versionFor = (call) => (call === `device:${boxA}` ? dates.first : dates.later);
        const s = await startAdapter({ api, now: () => NOW });
        try {
          n += 1;
          const first = okBody(await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-mixed-${n}-1` })));
          const label = `${path.name}, ${dates.name}`;
          assertUnavailable(first, GRAPH_REASON, `${label}: the replies do not agree on one dated graph version`);
          assert.equal(first.entities, undefined, `${label}: no grounding entities from an unconfirmed graph`);
          const lookups = api.countCalls(`device:${boxB}`);

          api.versionFor = () => G1; // every reply now names G1 with its own date: one dated graph version
          const reply = await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-mixed-${n}-2` }));
          const next = okBody(reply);
          assert.equal(next.status, path.consistent, `${label}: from one dated graph the pair is ${path.consistent}; got ${next.status}`);
          assert.notEqual(reply.headers["x-cache"], "HIT", `${label}: nothing was cached, so the next cached-ok request is no cache hit`);
          assert.equal(api.countCalls(`device:${boxB}`), lookups + 1, `${label}: nothing was cached: the next request built again`);
          if (path.consistent === "ok") assert.equal(next.kpVersion?.version, G1.dataAsOf, `${label}: the KP version is G1's data date`);
        } finally {
          await s.close();
        }
      });
    }
  }

  it("positive control: every reply with the same id and the same date gives ok, dated with that date", async () => {
    const api = new PerCallVersionApi();
    speSite(api);
    api.versionFor = () => ({ ...G1 }); // a fresh copy per call: equal id and date, not one shared object
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-mixed-control" })));
      assert.equal(body.status, "ok", `one dated graph version gives ok; got ${body.status}, issues ${JSON.stringify(body.issues)}`);
      assert.equal(body.kpVersion?.version, G1.dataAsOf);
    } finally {
      await s.close();
    }
  });
});

describe("round 6, CR-002: a fresh-required probe joins a build only on the same load with the same data date (contract section 10)", () => {
  it("an in-flight build on G1 dated 2026-12-04, then a fresh-required probe naming G1's id dated 2026-12-05: it does not join; it builds its own, which answers unavailable", async () => {
    // only the probe's reply carries the other date: every other reply names G1 dated 2026-12-04
    const { api, probeNext } = g1ExceptNextProbe();
    api.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer, naming G1 dated 2026-12-04; the graph reads are held
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 2_000 });
    let older: Promise<Reply> | undefined;
    try {
      older = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-redated-join-1" }));
      assert.ok(await waitFor(() => api.heldCount >= 2, 2_000), "the first build is in flight past its lookups, so its graph is known: G1 dated 2026-12-04");
      api.holdWhen = undefined;
      probeNext(G1_OTHER_DATE); // the fresh request's probe names G1's load id dated 2026-12-05
      const before = api.calls.length;

      const fresh = await withDeadline(
        postResolve(s.base, resolveRequest(SPE, { mode: "fresh-required", requestId: "req-redated-join-2" })),
        1_500,
      );
      assert.notEqual(fresh, TIMED_OUT, "the fresh request joined an in-flight build whose data date differs from its probe's instead of building its own");
      const calls = api.calls.slice(before);
      assert.ok(calls.includes(`device:${SPE[1]}`), `the request did not join: it built its own answer (its second-box lookup); calls: ${JSON.stringify(calls)}`);
      assert.deepEqual(
        api.log.filter((r) => r.call === `device:${SPE[0]}`).map((r) => r.graphId),
        [G1.id, G1.id],
        "the build's first lookup and the probe name the same load: only the data date differs",
      );
      assertUnavailable(
        okBody(fresh as Reply),
        GRAPH_REASON,
        "its own build's replies carry two data dates under one load (the probe 2026-12-05, the rest 2026-12-04)",
      );

      api.release();
      const a = okBody(await older);
      assert.equal(a.status, "ok", `the older request, all from G1 dated 2026-12-04, is still answered; issues ${JSON.stringify(a.issues)}`);
      assert.equal(a.kpVersion?.version, G1.dataAsOf, "the older answer is dated with its own build's data date, 2026-12-04");
    } finally {
      api.holdWhen = undefined;
      api.release();
      await older?.catch(() => undefined);
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 7 (pass-5 triage). CR-011: the data date is a real calendar date. Every reply of a build names one load with
// the same data date D, so D alone decides. A D of the right shape that is not on the calendar (a day its month does
// not have, 29 February in a common year, month 00 or 13), as a bare date or in a date-time, is no usable date: the
// build fails with NO_DATA_DATE, so the answer is `unavailable` with no knowledge, KP version or entities, on the
// success path and on both grounding paths, and nothing is cached. JavaScript's Date rolls an impossible day over into
// the next month, so the check cannot rest on it. A real D answers as usual, and every metrics.current.observedAt is a
// valid RFC 3339 date-time (the response schema's `format: date-time`).
// ---------------------------------------------------------------------------------------------------------------

/** One graph load for every reply of a round-7 build, dated `dataAsOf`. */
const loadDated = (dataAsOf: string): GraphVersion => ({
  id: "35c0cd7b-6a0e-4d4f-9c1a-000000001300",
  loadedAt: "2026-12-05T02:42:47Z",
  dataAsOf,
});

/** Data dates of the right shape that are not on the calendar. */
const IMPOSSIBLE_DATES = [
  "2026-02-30",
  "2026-04-31",
  "2026-02-29", // 2026 is not a leap year
  "2026-13-01",
  "2026-00-10",
  "2026-02-30T00:00:00Z",
  "2026-04-31T10:00:00+10:00",
];

/** Real data dates: a leap day, an ordinary day, and a date-time with an offset. */
const REAL_DATES = ["2028-02-29", "2026-12-05", "2026-12-05T10:00:00+10:00"];

/** The `unavailable` issue for NO_DATA_DATE: the resolver gives it reason `error`. */
const NO_DATA_REASON = /could not be reached or did not answer properly/;

/** The calendar date of a data date: the bare date, or the date part of a date-time. */
const datePart = (dataAsOf: string): string => dataAsOf.slice(0, 10);

let harnessFormat: ((value: string) => boolean) | null | undefined;

/**
 * The `date-time` format check of the platform conformance harness (ajv-formats, loaded from the harness's own
 * dependencies), when IM_INTENT_DIR names the platform checkout's baseline/intent folder as for
 * contract-conformance.test.ts; undefined otherwise.
 */
function harnessDateTime(): ((value: string) => boolean) | undefined {
  if (harnessFormat === undefined) {
    const intent = process.env.IM_INTENT_DIR;
    if (intent === undefined) {
      harnessFormat = null;
    } else {
      const harness = join(resolvePath(intent), "contracts/conformance/intelligence-adapter/v1");
      assert.ok(existsSync(join(harness, "node_modules", "ajv-formats")), `the harness needs its dependencies: npm ci in ${harness}`);
      const load = createRequire(join(harness, "package.json"));
      const formats = load("ajv-formats/dist/formats") as { fullFormats: Record<string, { validate: (value: string) => boolean }> };
      const format = formats.fullFormats["date-time"];
      assert.ok(format, "the harness's ajv-formats has a date-time format");
      harnessFormat = (value) => format.validate(value);
    }
  }
  return harnessFormat ?? undefined;
}

/** Every metrics.current.observedAt of an answer is a valid RFC 3339 date-time on the data date's calendar date. */
function assertReadingsValid(body: ResolveResponseBody, dataAsOf: string, label: string): void {
  const harness = harnessDateTime();
  const readings = allNodes(body).flatMap((node) => {
    const observedAt = node.metrics?.current?.observedAt;
    return observedAt === undefined ? [] : [{ id: node.resourceId, observedAt: String(observedAt) }];
  });
  assert.ok(readings.length > 0, `${label}: the answer has metrics.current readings to check`);
  for (const { id, observedAt } of readings) {
    assert.ok(isRfc3339DateTime(observedAt), `${label}: ${id} observedAt ${observedAt} is a valid RFC 3339 date-time`);
    if (harness) assert.ok(harness(observedAt), `${label}: ${id} observedAt ${observedAt} passes the harness's date-time format`);
    assert.ok(observedAt.startsWith(datePart(dataAsOf)), `${label}: ${id} observedAt ${observedAt} is on the data date ${dataAsOf}`);
  }
}

describe("round 7, CR-011: the data date is a real calendar date", () => {
  it("the strict RFC 3339 check refuses calendar roll-over, and agrees with the harness's date-time format when IM_INTENT_DIR is set", () => {
    const verdicts: Array<[string, boolean]> = [
      ["2026-02-30T00:00:00Z", false],
      ["2026-02-29T00:00:00Z", false],
      ["2026-04-31T10:00:00+10:00", false],
      ["2026-13-01T00:00:00Z", false],
      ["2026-00-10T00:00:00Z", false],
      ["2026-12-05T24:00:00Z", false],
      ["2026-12-05", false],
      ["2026-12-05T10:00:00", false],
      ["2026-02-28T00:00:00Z", true],
      ["2028-02-29T00:00:00Z", true],
      ["2000-02-29T00:00:00Z", true],
      ["2026-12-05T10:00:00+10:00", true],
      ["2026-12-05T10:00:00.123Z", true],
    ];
    const harness = harnessDateTime();
    for (const [value, valid] of verdicts) {
      assert.equal(isRfc3339DateTime(value), valid, `the strict check on ${value}`);
      if (harness) assert.equal(harness(value), valid, `the harness's date-time format on ${value}`);
    }
  });

  let n = 0;
  for (const dataAsOf of IMPOSSIBLE_DATES) {
    for (const path of PATHS) {
      it(`${path.name}, every reply dated ${dataAsOf}: unavailable, no knowledge, KP version or entities, and nothing cached`, async () => {
        const api = new PerCallVersionApi();
        path.site(api);
        const [, boxB] = path.boxes;
        api.versionFor = () => loadDated(dataAsOf); // a fresh copy per call: one load, one date
        const s = await startAdapter({ api, now: () => NOW });
        try {
          n += 1;
          const label = `${path.name}, data date ${dataAsOf}`;
          const first = okBody(await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-calendar-${n}-1` })));
          assertUnavailable(first, NO_DATA_REASON, `${label}: the date is not on the calendar, so the build has no usable data date (NO_DATA_DATE)`);
          assert.equal(first.entities, undefined, `${label}: no grounding entities without a usable data date`);
          const lookups = api.countCalls(`device:${boxB}`);

          api.versionFor = () => loadDated("2026-12-05"); // the same load, now on a real date
          const reply = await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-calendar-${n}-2` }));
          const next = okBody(reply);
          assert.notEqual(reply.headers["x-cache"], "HIT", `${label}: nothing was cached, so the next cached-ok request is no cache hit`);
          assert.equal(api.countCalls(`device:${boxB}`), lookups + 1, `${label}: nothing was cached: the next cached-ok request built again`);
          assert.equal(next.status, path.consistent, `${label}: on a real date the pair is ${path.consistent}; got ${next.status}, issues ${JSON.stringify(next.issues)}`);
        } finally {
          await s.close();
        }
      });
    }
  }

  for (const dataAsOf of REAL_DATES) {
    for (const path of PATHS) {
      it(`${path.name}, every reply dated ${dataAsOf}: ${path.consistent}${path.consistent === "ok" ? ", KP version on that date and every observedAt a valid RFC 3339 date-time" : ""}`, async () => {
        const api = new PerCallVersionApi();
        path.site(api);
        const [boxA] = path.boxes;
        api.versionFor = () => loadDated(dataAsOf);
        const s = await startAdapter({ api, now: () => NOW });
        try {
          n += 1;
          const label = `${path.name}, data date ${dataAsOf}`;
          const body = okBody(await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-calendar-${n}-1` })));
          assert.equal(body.status, path.consistent, `${label}: a real data date gives ${path.consistent}; got ${body.status}, issues ${JSON.stringify(body.issues)}`);
          if (path.consistent !== "ok") return;

          // the date part of a date-time; whether the version keeps the time as well is not decided, so either is taken
          const version = String(body.kpVersion?.version);
          assert.ok(
            version === datePart(dataAsOf) || version === dataAsOf,
            `${label}: kpVersion.version ${version} is the data date (${datePart(dataAsOf)}, or ${dataAsOf} as given)`,
          );
          assertReadingsValid(body, dataAsOf, label);

          const lookups = api.countCalls(`device:${boxA}`);
          const reply = await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-calendar-${n}-2` }));
          assert.equal(reply.headers["x-cache"], "HIT", `${label}: an answer on a real date is cached`);
          assert.equal(api.countCalls(`device:${boxA}`), lookups, `${label}: the cached answer needs no new lookup`);
        } finally {
          await s.close();
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Round 8 (pass-6 triage). CR-011: a date-time data date's fractional seconds are cut to at most 3 digits
// (milliseconds) in every emitted metrics.current.observedAt, never rounded. RFC 3339 allows a fraction of any length,
// but the harness's date-time format reads the whole seconds field, fraction included, as one JavaScript number, so
// 59.999999999999999999 becomes 60 and is refused. Cutting keeps the instant in its own second, never later than the
// data date, and the answer stays `ok`, cached answer included. A fraction of 3 digits or fewer is emitted as given,
// and a bare date is still midnight UTC. kpVersion.version is a version label, not a timestamp: it stays the whole
// upstream value.
// ---------------------------------------------------------------------------------------------------------------

/** An RFC 3339 date-time, with its fraction digits, offset sign and offset captured. */
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/i;

/** The number of fraction digits of a date-time; 0 for none. */
const fractionDigits = (value: string): number => INSTANT.exec(value)?.[7]?.length ?? 0;

/**
 * A date-time as an exact count of UTC seconds scaled by 10^digits, so a fraction of any length compares exactly. A
 * JavaScript Date keeps milliseconds only, so a value rounded into the next second could compare equal to its original.
 */
function exactInstant(value: string, digits: number): bigint {
  const match = INSTANT.exec(value);
  assert.ok(match, `${value} is an RFC 3339 date-time`);
  const [, year = "", month = "", day = "", hour = "", minute = "", second = "", fraction = "", sign, offsetHour = "0", offsetMinute = "0"] =
    match;
  const midnight = new Date(0);
  midnight.setUTCFullYear(Number(year), Number(month) - 1, Number(day)); // no 0-99 year mapping, unlike Date.UTC
  const offset = (sign === "-" ? -1 : 1) * (Number(offsetHour) * 3600 + Number(offsetMinute) * 60);
  const seconds = BigInt(midnight.getTime() / 1000) + BigInt(Number(hour) * 3600 + Number(minute) * 60 + Number(second) - offset);
  return seconds * 10n ** BigInt(digits) + BigInt(fraction.padEnd(digits, "0") || "0");
}

/** Whether date-time `a` is a later instant than date-time `b`, compared exactly, whatever their offsets. */
function isLater(a: string, b: string): boolean {
  const digits = Math.max(fractionDigits(a), fractionDigits(b));
  return exactInstant(a, digits) > exactInstant(b, digits);
}

interface FractionCase {
  name: string;
  /** The data date every reply of the build carries. */
  dataAsOf: string;
  /** The observedAt every metrics.current reading must carry. */
  observedAt: string;
}

const FRACTION_CASES: FractionCase[] = [
  { name: "a long fraction (UTC) is cut to 3 digits", dataAsOf: "2026-12-05T12:34:59.999999999999999999Z", observedAt: "2026-12-05T12:34:59.999Z" },
  {
    name: "a long fraction with an offset is cut to 3 digits, offset kept",
    dataAsOf: "2026-12-05T23:59:59.9999999+10:00",
    observedAt: "2026-12-05T23:59:59.999+10:00",
  },
  { name: "control: a 1-digit fraction is emitted as given", dataAsOf: "2026-12-05T12:34:59.5Z", observedAt: "2026-12-05T12:34:59.5Z" },
  { name: "control: a 3-digit fraction is emitted as given", dataAsOf: "2026-12-05T12:34:59.123Z", observedAt: "2026-12-05T12:34:59.123Z" },
  { name: "control: a bare date is midnight UTC", dataAsOf: "2026-12-05", observedAt: "2026-12-05T00:00:00Z" },
];

/**
 * Every metrics.current.observedAt of an answer passes the strict RFC 3339 check and, when IM_INTENT_DIR is set, the
 * harness's date-time format; is exactly `c.observedAt`, with at most 3 fraction digits; and, for a date-time data
 * date, is not later than the data date.
 */
function assertReadingsCut(body: ResolveResponseBody, c: FractionCase, label: string): void {
  assertReadingsValid(body, c.dataAsOf, label);
  const dateTime = INSTANT.test(c.dataAsOf);
  for (const node of allNodes(body)) {
    const observedAt = node.metrics?.current?.observedAt;
    if (observedAt === undefined) continue;
    const value = String(observedAt);
    assert.equal(value, c.observedAt, `${label}: ${node.resourceId} observedAt is ${c.observedAt} (fraction cut to milliseconds, never rounded)`);
    assert.ok(fractionDigits(value) <= 3, `${label}: ${node.resourceId} observedAt ${value} has at most 3 fraction digits`);
    if (dateTime) {
      assert.ok(!isLater(value, c.dataAsOf), `${label}: ${node.resourceId} observedAt ${value} is not later than the data date ${c.dataAsOf}`);
    }
  }
}

describe("round 8, CR-011: a data date's fractional seconds are cut to milliseconds in observedAt, never rounded", () => {
  it("the exact instant comparison sees a rounded value as later, and the harness refuses the long fraction but takes the cut one", () => {
    const long = "2026-12-05T12:34:59.999999999999999999Z";
    assert.equal(isLater("2026-12-05T12:35:00Z", long), true, "rounding into the next second is later than the original");
    assert.equal(isLater("2026-12-05T12:35:00.000Z", long), true, "rounding into the next second is later, with a fraction too");
    assert.equal(isLater("2026-12-05T12:34:59.999Z", long), false, "the cut value is not later than the original");
    assert.equal(isLater(long, "2026-12-05T12:34:59.999Z"), true, "the original is later than the cut value, by under a millisecond");
    assert.equal(isLater("2026-12-05T23:59:59.999+10:00", "2026-12-05T13:59:59.9999999Z"), false, "offsets are compared as instants");
    assert.equal(isLater("2026-12-06T00:00:00+10:00", "2026-12-05T13:59:59.9999999Z"), true, "the next second at +10:00 is later");
    const harness = harnessDateTime();
    if (harness) {
      assert.equal(harness(long), false, `the harness's date-time format refuses ${long}: it reads the seconds as 60`);
      assert.equal(harness("2026-12-05T12:34:59.999Z"), true, "the harness's date-time format takes the cut value");
      assert.equal(harness("2026-12-05T23:59:59.999+10:00"), true, "the harness's date-time format takes the cut value with an offset");
    }
  });

  let n = 0;
  for (const c of FRACTION_CASES) {
    it(`success (a normal pair), every reply dated ${c.dataAsOf}: ok, every observedAt ${c.observedAt}, kpVersion.version the whole data date (${c.name})`, async () => {
      const api = new PerCallVersionApi();
      speSite(api);
      api.versionFor = () => loadDated(c.dataAsOf);
      const s = await startAdapter({ api, now: () => NOW });
      try {
        n += 1;
        const label = `data date ${c.dataAsOf}`;
        const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: `req-fraction-${n}-1` })));
        assert.equal(body.status, "ok", `${label}: a real data date gives ok; got ${body.status}, issues ${JSON.stringify(body.issues)}`);
        assert.equal(body.kpVersion?.version, c.dataAsOf, `${label}: kpVersion.version is the whole upstream data date, not cut`);
        assertReadingsCut(body, c, label);

        const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: `req-fraction-${n}-2` }));
        assert.equal(reply.headers["x-cache"], "HIT", `${label}: the answer is cached`);
        const cached = okBody(reply);
        assert.equal(cached.kpVersion?.version, c.dataAsOf, `${label}, cached: kpVersion.version is the whole upstream data date`);
        assertReadingsCut(cached, c, `${label}, cached`);
      } finally {
        await s.close();
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Round 9 (pass-7 triage). CR-012: a data date is accepted only when its trimmed upstream value is at most 64
// characters. kpVersion.version is the whole data date, so it stays far below the response schema's 256-character
// limit on a text field whatever upstream sends; RFC 3339 puts no bound on a fraction, so the length must be bounded
// on its own. A longer value gives NO_DATA_DATE: `unavailable` (reason `error`), with no knowledge, KP version or
// grounding entities, and nothing cached, on the success path and on both grounding paths. Any real RFC 3339 date or
// date-time is well under 40 characters, so the bound never turns a real one away.
// ---------------------------------------------------------------------------------------------------------------

/** The longest data date the adapter accepts: characters of the trimmed upstream value. */
const DATA_DATE_MAX = 64;
/** The response schema's limit on kpVersion.version ($defs/text, maxLength 256). */
const VERSION_MAX = 256;

/** Exactly 64 characters: `2026-12-05T12:34:59.`, 43 nines (63 characters so far), then `Z`. */
const DATE_64 = `2026-12-05T12:34:59.${"9".repeat(43)}Z`;
/** 65 characters: one more nine than DATE_64. */
const DATE_65 = `2026-12-05T12:34:59.${"9".repeat(44)}Z`;
/** Codex's reproduction (pass 7): 237 nines, 258 characters, over the schema's 256 if copied into kpVersion.version. */
const DATE_CODEX = `2026-12-05T12:34:59.${"9".repeat(237)}Z`;
/** The observedAt each of them would give: the fraction cut to milliseconds. */
const CUT_TO_MS = "2026-12-05T12:34:59.999Z";

/**
 * The response schema's maxLength for kpVersion.version, read from the platform checkout when IM_INTENT_DIR names its
 * baseline/intent folder, as for harnessDateTime; VERSION_MAX otherwise.
 */
function schemaVersionMax(): number {
  const intent = process.env.IM_INTENT_DIR;
  if (intent === undefined) return VERSION_MAX;
  const file = join(resolvePath(intent), "contracts/schemas/intelligence-adapter/v1/resolve-response.schema.json");
  const schema = JSON.parse(readFileSync(file, "utf8")) as {
    $defs: { kpVersion: { properties: { version: { $ref: string } } }; text: { maxLength: number } };
  };
  assert.equal(schema.$defs.kpVersion.properties.version.$ref, "#/$defs/text", "kpVersion.version is a schema text field");
  return schema.$defs.text.maxLength;
}

describe("round 9, CR-012: a data date is accepted only when its trimmed upstream value is at most 64 characters", () => {
  it("the test values are 64, 65 and 258 characters, each a valid RFC 3339 date-time, so only their length can refuse one", () => {
    assert.equal(DATE_64.length, DATA_DATE_MAX, "DATE_64 is exactly 64 characters");
    assert.equal(DATE_65.length, DATA_DATE_MAX + 1, "DATE_65 is 65 characters");
    assert.equal(DATE_CODEX.length, 258, "Codex's value is 258 characters");
    for (const value of [DATE_64, DATE_65, DATE_CODEX]) {
      assert.ok(isRfc3339DateTime(value), `the strict RFC 3339 check takes the ${value.length}-character value`);
    }
    assert.equal(schemaVersionMax(), VERSION_MAX, "the response schema limits kpVersion.version to 256 characters");
    const harness = harnessDateTime();
    if (harness) assert.equal(harness(CUT_TO_MS), true, `the harness's date-time format takes ${CUT_TO_MS}`);
  });

  it(`success (a normal pair), every reply dated with exactly ${DATA_DATE_MAX} characters: ok, kpVersion.version the whole value within the schema's ${VERSION_MAX}, every observedAt ${CUT_TO_MS}, then a cache hit`, async () => {
    assert.equal(DATE_64.length, 64, "the data date is exactly 64 characters");
    const api = new PerCallVersionApi();
    speSite(api);
    api.versionFor = () => loadDated(DATE_64);
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const label = "data date of 64 characters";
      const c: FractionCase = { name: label, dataAsOf: DATE_64, observedAt: CUT_TO_MS };
      const body = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-length-64-1" })));
      assert.equal(body.status, "ok", `${label}: a data date of at most 64 characters gives ok; got ${body.status}, issues ${JSON.stringify(body.issues)}`);
      const version = String(body.kpVersion?.version);
      assert.equal(version, DATE_64, `${label}: kpVersion.version is the whole 64-character data date, not cut`);
      assert.ok(version.length <= schemaVersionMax(), `${label}: kpVersion.version has ${version.length} characters, within the schema's ${schemaVersionMax()}`);
      assertReadingsCut(body, c, label);

      const lookups = api.countCalls(`device:${SPE[0]}`);
      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-length-64-2" }));
      assert.equal(reply.headers["x-cache"], "HIT", `${label}: the answer is cached, so the next cached-ok request is a cache hit`);
      assert.equal(api.countCalls(`device:${SPE[0]}`), lookups, `${label}: the cached answer needs no new lookup`);
      const cached = okBody(reply);
      assert.equal(cached.status, "ok", `${label}, cached: ok`);
      assert.equal(cached.kpVersion?.version, DATE_64, `${label}, cached: kpVersion.version is the whole 64-character data date`);
      assertReadingsCut(cached, c, `${label}, cached`);
    } finally {
      await s.close();
    }
  });

  let n = 0;
  for (const path of PATHS) {
    it(`${path.name}, every reply dated with ${DATA_DATE_MAX + 1} characters: unavailable (NO_DATA_DATE), no knowledge, KP version or entities, and nothing cached; on a real date the next request builds again`, async () => {
      assert.equal(DATE_65.length, 65, "the data date is 65 characters");
      const api = new PerCallVersionApi();
      path.site(api);
      const [, boxB] = path.boxes;
      api.versionFor = () => loadDated(DATE_65);
      const s = await startAdapter({ api, now: () => NOW });
      try {
        n += 1;
        const label = `${path.name}, data date of 65 characters`;
        const first = okBody(await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-length-65-${n}-1` })));
        assertUnavailable(first, NO_DATA_REASON, `${label}: over 64 characters, so the build has no usable data date (NO_DATA_DATE)`);
        assert.equal(first.entities, undefined, `${label}: no grounding entities without a usable data date`);
        const lookups = api.countCalls(`device:${boxB}`);

        api.versionFor = () => loadDated("2026-12-05"); // the same load, now on a real date
        const reply = await postResolve(s.base, resolveRequest(path.boxes, { mode: "cached-ok", requestId: `req-length-65-${n}-2` }));
        const next = okBody(reply);
        assert.notEqual(reply.headers["x-cache"], "HIT", `${label}: nothing was cached, so the next cached-ok request is no cache hit`);
        assert.equal(api.countCalls(`device:${boxB}`), lookups + 1, `${label}: nothing was cached: the next cached-ok request built again`);
        assert.equal(next.status, path.consistent, `${label}: on a real date the pair is ${path.consistent}; got ${next.status}, issues ${JSON.stringify(next.issues)}`);
      } finally {
        await s.close();
      }
    });
  }

  it("success (a normal pair), every reply dated with Codex's 258-character value: unavailable (NO_DATA_DATE), and nothing cached", async () => {
    assert.equal(DATE_CODEX.length, 258, "the data date is 258 characters");
    const api = new PerCallVersionApi();
    speSite(api);
    api.versionFor = () => loadDated(DATE_CODEX);
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const label = "success, Codex's data date of 258 characters";
      const first = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-length-codex-1" })));
      assertUnavailable(first, NO_DATA_REASON, `${label}: over 64 characters, so the build has no usable data date (NO_DATA_DATE)`);
      const lookups = api.countCalls(`device:${SPE[1]}`);

      const reply = await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-length-codex-2" }));
      assert.notEqual(reply.headers["x-cache"], "HIT", `${label}: nothing was cached, so the next cached-ok request is no cache hit`);
      assert.equal(api.countCalls(`device:${SPE[1]}`), lookups + 1, `${label}: nothing was cached: the next cached-ok request built again`);
      assertUnavailable(okBody(reply), NO_DATA_REASON, `${label}, again: still unavailable`);
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Issue 14. The context path uses this resolver unchanged (PRD, The context path): the 9 s budget, one build with its own
// lifetime that outlives its caller and fills the cache, one probe for fresh-required, the build slots and the cache of
// 200 pairs. These tests send II MS's retries as requests that name the pair only in the `context`, with no scope entity,
// so the answers have no entity results.
// ---------------------------------------------------------------------------------------------------------------

describe("issue 14: the context path under II MS's retries and under saturation", () => {
  const ctx = (boxes: readonly string[], options: Parameters<typeof contextOnly>[1] = {}) => contextOnly([boxes], { mode: "cached-ok", ...options });

  it("a build cut off at the budget is joined by a cached-ok retry: one build answers both, and a third attempt is answered from the cache", async () => {
    const { api } = speSite();
    api.holding = true;
    const clock = countingClock();
    const s = await startAdapter({ api, now: clock.now, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      const cut = await postResolve(s.base, ctx(SPE, { requestId: "req-ctx-cut-1" }));
      assertUnavailable(okBody(cut), STILL_RESOLVING_TEXT, "attempt 1 is cut off at the budget", "still-resolving");
      assert.equal(cut.headers["x-cache"], undefined);
      assert.equal(Object.hasOwn(okBody(cut), "entities"), false, "an unavailable answer has no entity results");

      api.holding = false; // new calls answer at once; the first build's held calls stay held
      const reads = clock.reads();
      const retry = tracked(postResolve(s.base, ctx(SPE, { requestId: "req-ctx-cut-2" })));
      assert.ok(await waitFor(() => clock.reads() > reads, 2_000), "the retry reached the resolver while the build was in flight");
      await turn();
      assert.equal(retry.settled(), false, "the retry waits for the build it joined");
      api.release();
      const joined = await retry.reply;
      const body = okBody(joined);
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.equal(body.requestId, "req-ctx-cut-2");
      assert.deepEqual(body.entities, [], "no scope entity, so no entity result");
      assert.equal(joined.headers["x-cache"], "HIT");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 1, "one build for both attempts");

      const before = api.calls.length;
      const third = await postResolve(s.base, ctx(SPE, { requestId: "req-ctx-cut-3" }));
      assert.equal(okBody(third).status, "ok");
      assert.equal(third.headers["x-cache"], "HIT");
      assert.deepEqual(api.calls.slice(before), [], "the third attempt makes no Episteme call");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a fresh-required retry before the flight's first dated reply builds its own: its probe cannot confirm a flight whose graph is unknown", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.holding = true; // the first build's lookups are held, so no reply has named its graph
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      const cut = await postResolve(s.base, ctx(SPE, { mode: "fresh-required", requestId: "req-ctx-fresh-1" }));
      assertUnavailable(okBody(cut), STILL_RESOLVING_TEXT, "attempt 1 is cut off at the budget", "still-resolving");

      api.holding = false; // the retry's own calls answer at once; the first build's two lookups stay held
      const retry = await postResolve(s.base, ctx(SPE, { mode: "fresh-required", requestId: "req-ctx-fresh-2" }));
      const body = okBody(retry);
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.deepEqual(body.entities, []);
      assert.equal(retry.headers["x-cache"], "MISS", "its own build, not the flight");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "the first build's lookup and the retry's own build, whose first lookup is its probe");

      api.release(); // the first build ends later and must not replace the newer entry
      const third = await postResolve(s.base, ctx(SPE, { requestId: "req-ctx-fresh-3" }));
      assert.equal(okBody(third).status, "ok");
      assert.equal(third.headers["x-cache"], "HIT");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a fresh-required retry after the flight's first dated reply joins it, after one probe call that names the same load and date", async () => {
    const { api } = speSite();
    api.reload(G1);
    api.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer and name G1; the graph reads after them are held
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      const cut = await postResolve(s.base, ctx(SPE, { requestId: "req-ctx-dated-1" }));
      assertUnavailable(okBody(cut), STILL_RESOLVING_TEXT, "attempt 1 is cut off at the budget", "still-resolving");
      api.holdWhen = undefined;
      const before = api.calls.length;
      const retry = tracked(postResolve(s.base, ctx(SPE, { mode: "fresh-required", requestId: "req-ctx-dated-2" })));
      assert.ok(await waitFor(() => api.calls.length > before, 1_000), "the retry made its probe");
      await turn();
      assert.deepEqual(api.calls.slice(before), [`device:${SPE[0]}`], "one probe call and nothing else: it joined the flight");
      assert.equal(retry.settled(), false, "it waits for the build it joined");
      api.release();
      const reply = await retry.reply;
      const body = okBody(reply);
      assert.equal(body.status, "ok");
      assert.equal(reply.headers["x-cache"], "HIT");
      assert.equal(body.kpVersion?.version, G1.dataAsOf);
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "one lookup of the build and one probe");
    } finally {
      api.holdWhen = undefined;
      api.release();
      await s.close();
    }
  });

  it("a run that starts with a full cache: the build of the 201st pair evicts the oldest entry, and the retry is answered from the new one", async () => {
    const { api, pairs } = manySites(201);
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 300, buildLifetimeMs: 5_000, maxBuilds: 16 });
    try {
      for (let at = 0; at < 200; at += 8) {
        const batch = pairs.slice(at, Math.min(at + 8, 200));
        const replies = await Promise.all(batch.map((boxes, i) => postResolve(s.base, resolveRequest(boxes, { mode: "cached-ok", requestId: `req-fill-${at + i}` }))));
        for (const reply of replies) assert.equal(okBody(reply).status, "ok");
      }
      const [oldest, second, newest, fresh] = [0, 1, 199, 200].map((i) => at(pairs, i)) as [[string, string], [string, string], [string, string], [string, string]];
      const before = api.calls.length;
      assert.equal((await postResolve(s.base, resolveRequest(oldest, { mode: "cached-ok" }))).headers["x-cache"], "HIT", "the cache holds all 200 pairs");
      assert.deepEqual(api.calls.slice(before), []);

      api.holding = true;
      const cut = await postResolve(s.base, ctx(fresh, { requestId: "req-ctx-full-1" }));
      assertUnavailable(okBody(cut), STILL_RESOLVING_TEXT, "attempt 1 is cut off at the budget", "still-resolving");
      api.holding = false;
      api.release(); // the build ends in the background and stores its answer, which evicts the oldest entry

      const retry = await postResolve(s.base, ctx(fresh, { requestId: "req-ctx-full-2" }));
      assert.equal(okBody(retry).status, "ok");
      assert.equal(retry.headers["x-cache"], "HIT", "the retry is answered from the entry the build stored, or joins the build");
      assert.equal(api.countCalls(`device:${fresh[0]}`), 1, "one build");

      const settled = api.calls.length;
      assert.equal((await postResolve(s.base, resolveRequest(newest, { mode: "cached-ok" }))).headers["x-cache"], "HIT");
      assert.equal((await postResolve(s.base, ctx(fresh, { requestId: "req-ctx-full-3" }))).headers["x-cache"], "HIT");
      assert.equal((await postResolve(s.base, resolveRequest(second, { mode: "cached-ok" }))).headers["x-cache"], "HIT");
      assert.deepEqual(api.calls.slice(settled), [], "the other 199 entries and the new one are still stored");
      const evicted = await postResolve(s.base, ctx(oldest, { requestId: "req-ctx-full-4" }));
      assert.equal(okBody(evicted).status, "ok");
      assert.equal(evicted.headers["x-cache"], "MISS", "the oldest entry was evicted by the new one, so its pair is built again");
      assert.ok(api.calls.length > settled);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("every build slot busy: a new pair is unavailable (busy) at once on every attempt, with no Episteme call; a cached pair is still served", async () => {
    const api = twoSites();
    const { pairs } = manySites(2, api);
    const [warm, victim] = [at(pairs, 0), at(pairs, 1)];
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 5_000, buildLifetimeMs: 5_000, maxBuilds: 2 });
    let first: Promise<Reply> | undefined;
    let second: Promise<Reply> | undefined;
    try {
      assert.equal(okBody(await postResolve(s.base, resolveRequest(warm, { mode: "cached-ok" }))).status, "ok");
      api.holding = true;
      first = postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-slot-1" }));
      await untilBuilding(api, tracked(first));
      second = postResolve(s.base, ctx(ASR, { requestId: "req-slot-2" }));
      await untilBuilding(api, tracked(second), 4); // both slots hold a build
      api.holding = false;
      const before = api.calls.length;

      for (const attempt of [1, 2, 3]) {
        const reply = await withDeadline(postResolve(s.base, ctx(victim, { requestId: `req-slot-busy-${attempt}` })), 1_000);
        assert.notEqual(reply, TIMED_OUT, `attempt ${attempt} waited instead of being answered at once`);
        const body = okBody(reply as Reply);
        assertUnavailable(body, BUSY_REASON, `attempt ${attempt}: every slot is busy`);
        assert.equal(Object.hasOwn(body, "entities"), false, "an unavailable answer has no entity results");
        assert.equal((reply as Reply).headers["x-cache"], undefined);
      }
      const fresh = await withDeadline(postResolve(s.base, ctx(warm, { mode: "fresh-required", requestId: "req-slot-fresh" })), 1_000);
      assert.notEqual(fresh, TIMED_OUT, "a fresh-required request needs a slot for its probe, and is answered busy at once");
      assertUnavailable(okBody(fresh as Reply), BUSY_REASON, "fresh-required: its probe needs a slot");
      assert.deepEqual(api.calls.slice(before), [], "no refused request reaches Episteme");

      const cached = await postResolve(s.base, ctx(warm, { requestId: "req-slot-cached" }));
      assert.equal(okBody(cached).status, "ok", "a cached pair is served though every slot is busy");
      assert.equal(cached.headers["x-cache"], "HIT");

      api.release();
      await first;
      await second;
      const retry = await postResolve(s.base, ctx(victim, { requestId: "req-slot-retry" }));
      assert.equal(okBody(retry).status, "ok", "once the builds end their slots are free");
      assert.equal(retry.headers["x-cache"], "MISS");
    } finally {
      api.holding = false;
      api.release();
      await first?.catch(() => undefined);
      await second?.catch(() => undefined);
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Issue 24. The issue code of an `unavailable` answer names its cause (the design note's section 1, rows by number):
//   `kp-failed`      only when every try of an Episteme call failed with a refused or broken connection, 502, 503 or 504
//                    (the client's UPSTREAM_UNAVAILABLE) and the tries ended inside the waiting caller's budget (row 1);
//   `still-resolving` only when the budget runs out while the caller waits on a build, which carries on (row 8);
//   `kp-unavailable` for everything else, a code added later included (rows 2 to 7, 9 to 15), and `response-too-large`
//                    keeps its own code (row 16).
// Each answer carries exactly one issue, so no answer carries two codes, and a failure is never cached.
// ---------------------------------------------------------------------------------------------------------------

type Plan = "serve" | "hold" | "refuse" | "timeout" | "not-json" | number;

/**
 * The real EpistemeClient over a fetch that serves `api` in the shape of the real API, and applies a plan to each
 * request: serve it, hold it until `release()` (an abort ends it), fail it as a refused connection or a call timeout,
 * answer a reply that is not JSON, or answer an HTTP status. `plan(url, n)` gets the request's label and which try of
 * that request this is (1 for the first). The client's retry waits are held until `endWaits()`, or are instant.
 */
function viaClient(api: FakeApi, options: { maxConcurrent?: number; instantWaits?: boolean } = {}) {
  const held: Array<() => void> = [];
  const waits: Array<() => void> = [];
  const fetched: string[] = [];
  const tries = new Map<string, number>();
  const state: { plan: (label: string, n: number) => Plan } = { plan: () => "serve" };
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const label = labelOf(url);
    fetched.push(label);
    const n = (tries.get(label) ?? 0) + 1;
    tries.set(label, n);
    const what = state.plan(label, n);
    if (what === "refuse") throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    if (what === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    if (what === "not-json") return new Response("<html>nope</html>", { status: 200 });
    if (typeof what === "number") return new Response("{}", { status: what });
    if (what === "hold") {
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        held.push(resolve);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return serve(api, url, true);
  }) as typeof fetch;
  const client = new EpistemeClient({
    baseUrl: "https://episteme.example/api/v1/knowledge",
    ontologyId: "1000053",
    apiKey: "kpi_issue24_key_Q7X",
    minIntervalMs: 0,
    timeoutMs: 60_000,
    fetchImpl,
    sleep: options.instantWaits ? async () => undefined : () => new Promise<void>((resolve) => waits.push(resolve)),
    ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
  });
  return {
    client,
    fetched,
    plan: (fn: (label: string, n: number) => Plan) => void (state.plan = fn),
    /** Answers every held request. */
    release: () => held.splice(0).forEach((resolve) => resolve()),
    /** Ends every retry wait the client is in. */
    endWaits: () => waits.splice(0).forEach((resolve) => resolve()),
    inWait: () => waits.length,
  };
}

/** The request for the SPE pair, cached-ok unless said. */
const spe24 = (requestId: string, mode: "cached-ok" | "fresh-required" = "cached-ok") => resolveRequest(SPE, { mode, requestId });

describe("issue 24, row 8: the budget runs out while the caller waits on a build: still-resolving, and a retry finds the build done", () => {
  /** Once Episteme answers: the build ends, and a retry on the same replica is answered ok from the cache. */
  async function retryIsOk(base: string, api: FakeApi, mode: "cached-ok" | "fresh-required" = "cached-ok"): Promise<void> {
    assert.ok(await quiet(api), "the build has finished");
    const retry = await postResolve(base, spe24("req-24-retry", mode));
    assert.equal(okBody(retry).status, "ok", `the retry on the same replica; issues: ${JSON.stringify(okBody(retry).issues)}`);
    assert.equal(retry.headers["x-cache"], "HIT", "the retry is answered by what the build stored");
  }

  it("a build the caller started: the answer is still-resolving, with its fixed text and severity, and the build carries on", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000 });
    try {
      const reply = await postResolve(s.base, spe24("req-24-started"));
      const body = okBody(reply);
      assertUnavailable(body, STILL_RESOLVING_TEXT, "the caller started the build and its budget ran out", "still-resolving");
      assert.equal(body.issues?.[0]?.severity, "error");
      assert.equal(body.issues?.[0]?.ref, undefined, "an issue about no entity has no ref");
      assert.equal(reply.headers["x-cache"], undefined, "no knowledge, so no X-Cache");
      const budgetLog = s.logs.filter((entry) => entry.msg === "knowledge plane unavailable");
      assert.deepEqual(budgetLog.map((entry) => entry.code), ["OVER_BUDGET"], "the warn line keeps the adapter's code for the budget");
      assert.deepEqual(api.log.filter((r) => r.aborted), [], "the build was not aborted");
      api.holding = false;
      api.release();
      await retryIsOk(s.base, api);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a build joined by a cached-ok request: the joiner's budget runs out while the build is still held: still-resolving", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      assertUnavailable(okBody(await postResolve(s.base, spe24("req-24-join-1"))), STILL_RESOLVING_TEXT, "the starter", "still-resolving");
      api.holding = false; // new calls answer at once; the build's held calls stay held
      const before = api.calls.length;
      const joiner = okBody(await postResolve(s.base, spe24("req-24-join-2")));
      assertUnavailable(joiner, STILL_RESOLVING_TEXT, "the joiner is waiting on the build when its own budget runs out", "still-resolving");
      assert.deepEqual(api.calls.slice(before), [], "the joiner made no Episteme call of its own");
      api.release();
      await retryIsOk(s.base, api);
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a fresh-required request that builds its own (nothing to reuse): still-resolving at the budget", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000 });
    try {
      assertUnavailable(
        okBody(await postResolve(s.base, spe24("req-24-fresh-own", "fresh-required"))),
        STILL_RESOLVING_TEXT,
        "its first lookup is the probe of its own build, which carries on",
        "still-resolving",
      );
      api.holding = false;
      api.release();
      await retryIsOk(s.base, api, "fresh-required");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("a fresh-required request that joins a build after a matching probe: still-resolving at the budget", async () => {
    const { api } = speSite();
    api.holdWhen = (call) => !call.startsWith("device:"); // the lookups answer and name the graph; the graph reads after them are held
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      assertUnavailable(okBody(await postResolve(s.base, spe24("req-24-probe-1"))), STILL_RESOLVING_TEXT, "the build's starter", "still-resolving");
      api.holdWhen = undefined;
      const before = api.calls.length;
      const joined = okBody(await postResolve(s.base, spe24("req-24-probe-2", "fresh-required")));
      assertUnavailable(joined, STILL_RESOLVING_TEXT, "it joined the build after one probe, and waits on it", "still-resolving");
      assert.deepEqual(api.calls.slice(before), [`device:${SPE[0]}`], "one probe call and nothing else: it joined the build");
      api.release();
      await retryIsOk(s.base, api);
    } finally {
      api.holdWhen = undefined;
      api.release();
      await s.close();
    }
  });

  it("a build in its rebuild (the graph was reloaded during the first build): still-resolving at the budget", async () => {
    const { api } = speSite();
    api.reloadDuringNextBuilds(G2); // the first build reads two loads, so it is built once more
    let lookups = 0;
    api.holdWhen = (call) => {
      if (call === `device:${SPE[0]}`) lookups++;
      return lookups >= 2; // everything from the rebuild's first lookup on is held
    };
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 200, buildLifetimeMs: 5_000 });
    try {
      const body = okBody(await postResolve(s.base, spe24("req-24-rebuild")));
      assert.equal(lookups, 2, "the first build was made once more, and the rebuild is the one held");
      assertUnavailable(body, STILL_RESOLVING_TEXT, "the caller waits on the rebuild when its budget runs out", "still-resolving");
      api.holdWhen = undefined;
      api.release();
      await retryIsOk(s.base, api);
    } finally {
      api.holdWhen = undefined;
      api.release();
      await s.close();
    }
  });

  it("a build queued for a call slot in the Episteme client: still-resolving at the budget", async () => {
    const { api } = speSite();
    const episteme = viaClient(api, { maxConcurrent: 1 });
    episteme.plan(() => "hold");
    const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      const body = okBody(await postResolve(s.base, spe24("req-24-queued")));
      assert.deepEqual(episteme.fetched.length, 1, `one call holds the only slot and the build's other lookup waits in the queue; fetched ${JSON.stringify(episteme.fetched)}`);
      assertUnavailable(body, STILL_RESOLVING_TEXT, "the build is queued for a call slot when the caller's budget runs out", "still-resolving");
      episteme.plan(() => "serve");
      episteme.release();
      await retryIsOk(s.base, api);
    } finally {
      episteme.plan(() => "serve");
      episteme.release();
      await s.close();
    }
  });

  it("a build in a retry wait of the Episteme client (a 503 on its first try): still-resolving at the budget", async () => {
    const { api } = speSite();
    const episteme = viaClient(api);
    let first = true;
    episteme.plan(() => (first ? ((first = false), 503) : "serve")); // only the very first request of the build gets a 503
    const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      const body = okBody(await postResolve(s.base, spe24("req-24-retry-wait")));
      assert.ok(episteme.inWait() > 0, "the build is in a retry wait when the caller's budget runs out");
      assertUnavailable(body, STILL_RESOLVING_TEXT, "the caller's budget ran out inside the build's retry wait", "still-resolving");
      episteme.endWaits(); // the retry goes on, and the build ends
      await retryIsOk(s.base, api);
    } finally {
      episteme.endWaits();
      await s.close();
    }
  });
});

describe("issue 24, rows 9 and 10: no answer to retry for: kp-unavailable, with the timeout text", () => {
  it("row 9: a fresh-required probe held past the budget, with a cached entry: kp-unavailable, the probe is aborted and its slot is freed", async () => {
    const api = twoSites();
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 100, buildLifetimeMs: 5_000, maxBuilds: 1 });
    try {
      assert.equal(okBody(await postResolve(s.base, spe24("req-24-p1-warm"))).status, "ok");
      api.holding = true;
      const body = okBody(await postResolve(s.base, spe24("req-24-p1", "fresh-required")));
      assertUnavailable(body, TIMEOUT_REASON, "nothing carries on for this request: the probe is cut off", "kp-unavailable");
      assert.ok(await waitFor(() => api.heldCount === 0, 2_000), "the probe was aborted with the caller's budget");
      api.holding = false;
      const next = okBody(await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-24-p1-next" })));
      assert.equal(next.status, "ok", "the probe's slot is free: the only slot is not held by it");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("row 9: a fresh-required probe held past the budget, with a build in flight: kp-unavailable, the probe's slot is freed", async () => {
    const api = twoSites();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000, maxBuilds: 2 });
    try {
      assertUnavailable(okBody(await postResolve(s.base, spe24("req-24-p2-build"))), STILL_RESOLVING_TEXT, "the build's starter", "still-resolving");
      const body = okBody(await postResolve(s.base, spe24("req-24-p2", "fresh-required")));
      assertUnavailable(body, TIMEOUT_REASON, "a probe over a build in flight is cut off: nothing carries on for this request", "kp-unavailable");
      api.holding = false;
      const next = okBody(await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-24-p2-next" })));
      assert.equal(next.status, "ok", "the build holds one slot and the probe's slot is free again, so another pair is built");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });

  it("row 9: a probe in a retry wait of the client when the budget runs out: kp-unavailable, and no further try starts", async () => {
    const api = twoSites();
    const episteme = viaClient(api);
    const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000, maxBuilds: 1 });
    try {
      assert.equal(okBody(await postResolve(s.base, spe24("req-24-p3-warm"))).status, "ok");
      episteme.plan(() => 503); // the probe's lookup gets a 503, and the client waits to retry
      const body = okBody(await postResolve(s.base, spe24("req-24-p3", "fresh-required")));
      assert.ok(episteme.inWait() > 0, "the probe is in a retry wait when the budget runs out");
      assertUnavailable(body, TIMEOUT_REASON, "the probe's retries stop with the caller's budget", "kp-unavailable");
      const tries = episteme.fetched.length;
      episteme.plan(() => "serve");
      episteme.endWaits();
      await delay(50);
      assert.equal(episteme.fetched.length, tries, "no try starts after the budget: the wait was cancelled");
      const next = okBody(await postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-24-p3-next" })));
      assert.equal(next.status, "ok", "the probe's slot is free");
    } finally {
      episteme.plan(() => "serve");
      episteme.endWaits();
      await s.close();
    }
  });

  it("row 9: a probe waiting in the client's call queue when the budget runs out: kp-unavailable", async () => {
    const api = twoSites();
    const episteme = viaClient(api, { maxConcurrent: 1 });
    const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000, maxBuilds: 2 });
    let other: Promise<Reply> | undefined;
    try {
      assert.equal(okBody(await postResolve(s.base, spe24("req-24-p4-warm"))).status, "ok");
      episteme.plan(() => "hold");
      other = postResolve(s.base, resolveRequest(ASR, { mode: "cached-ok", requestId: "req-24-p4-other" })); // takes the only call slot
      const held = episteme.fetched.length;
      assert.ok(await waitFor(() => episteme.fetched.length > held, 2_000), "the other pair's build holds the call slot");
      const body = okBody(await postResolve(s.base, spe24("req-24-p4", "fresh-required")));
      assertUnavailable(body, TIMEOUT_REASON, "the probe waits in the queue and is cut off with the budget", "kp-unavailable");
      assertUnavailable(okBody(await other), STILL_RESOLVING_TEXT, "the other pair's caller waits on its build", "still-resolving");
    } finally {
      episteme.plan(() => "serve");
      episteme.release();
      await other?.catch(() => undefined);
      await s.close();
    }
  });

  it("row 10: a late joiner of a build that reaches its lifetime: kp-unavailable, not still-resolving (the build stopped)", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 300, buildLifetimeMs: 450 });
    try {
      assertUnavailable(okBody(await postResolve(s.base, spe24("req-24-life-1"))), STILL_RESOLVING_TEXT, "the starter is cut off at its budget", "still-resolving");
      const joiner = okBody(await postResolve(s.base, spe24("req-24-life-2"))); // joins at about 0.3 s; the build ends at 0.45 s
      assertUnavailable(joiner, TIMEOUT_REASON, "the build the joiner waits on reached its lifetime and was aborted", "kp-unavailable");
      assert.ok(await waitFor(() => api.heldCount === 0, 3_000), "the build was aborted at its lifetime");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });
});

describe("issue 24, row 1 and row 11: kp-failed, from the client's UPSTREAM_UNAVAILABLE, for the starter and a joiner of the build", () => {
  const MARK = "ZZISSUE24-UPSTREAM-TEXT";

  it("a build that fails with UPSTREAM_UNAVAILABLE: kp-failed with its fixed text, logged by that code, nothing cached", async () => {
    const { api } = speSite();
    api.failWith(upstream("UPSTREAM_UNAVAILABLE", `Episteme answered HTTP 503. ${MARK}`), "nb:");
    const s = await startAdapter({ api, now: () => NOW });
    try {
      const reply = await postResolve(s.base, spe24("req-24-failed-1"));
      const body = okBody(reply);
      assertUnavailable(body, KP_FAILED_TEXT, "every try failed with an outage cause", "kp-failed");
      assert.equal(body.issues?.[0]?.severity, "error");
      assert.equal(reply.headers["x-cache"], undefined);
      assert.ok(!reply.text.includes(MARK), "the answer quotes nothing from Episteme");
      const warnings = s.logs.filter((entry) => entry.msg === "knowledge plane unavailable");
      assert.deepEqual(warnings.map((entry) => entry.code), ["UPSTREAM_UNAVAILABLE"], "the warn line carries the adapter's own code");
      assert.ok(!JSON.stringify(s.logs).includes(MARK), "and no text of Episteme's");

      api.recover();
      const next = await postResolve(s.base, spe24("req-24-failed-2"));
      assert.equal(okBody(next).status, "ok", "a failure is never cached, and nothing remembers kp-failed");
      assert.equal(next.headers["x-cache"], "MISS");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "the next request built again");
    } finally {
      await s.close();
    }
  });

  for (const [code, expected] of [
    ["UPSTREAM_UNAVAILABLE", "kp-failed"],
    ["UPSTREAM_UNREACHABLE", "kp-unavailable"],
  ] as const) {
    it(`the starter and a joiner of a build that fails with ${code}: both get ${expected}`, async () => {
      const { api } = speSite();
      api.holding = true;
      const s = await startAdapter({ api, now: () => NOW, budgetMs: 5_000, buildLifetimeMs: 5_000 });
      try {
        const starter = tracked(postResolve(s.base, spe24("req-24-both-1")));
        await untilBuilding(api, starter);
        const joiner = tracked(postResolve(s.base, spe24("req-24-both-2")));
        await delay(50);
        assert.equal(joiner.settled(), false, "the joiner waits on the build");
        api.failWith(upstream(code, "A fixed message."), "nb:"); // the build fails at its second step
        api.holding = false;
        api.release();
        for (const [who, reply] of [["the starter", starter], ["the joiner", joiner]] as const) {
          assertUnavailableCode(okBody(await reply.reply), expected, who);
        }
        assert.equal(api.countCalls(`device:${SPE[0]}`), 1, "one build served both");
      } finally {
        api.holding = false;
        api.release();
        await s.close();
      }
    });
  }

  it("the next request after a build fails past the budget: attempt 2 joins and gets the build's code; attempt 3 builds again and is ok, never a remembered kp-failed", async () => {
    const { api } = speSite();
    api.holding = true;
    const s = await startAdapter({ api, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      assertUnavailable(okBody(await postResolve(s.base, spe24("req-24-next-1"))), STILL_RESOLVING_TEXT, "attempt 1 is cut off at the budget", "still-resolving");
      const second = tracked(postResolve(s.base, spe24("req-24-next-2")));
      await delay(30);
      assert.equal(second.settled(), false, "attempt 2 joined the build");
      api.failWith(upstream("UPSTREAM_UNAVAILABLE", "Episteme answered HTTP 503."), "nb:"); // the build fails after its starter left
      api.holding = false;
      api.release();
      assertUnavailable(okBody(await second.reply), KP_FAILED_TEXT, "attempt 2 gets the code of the build it joined", "kp-failed");

      api.recover();
      const third = await postResolve(s.base, spe24("req-24-next-3"));
      assert.equal(okBody(third).status, "ok", `attempt 3 builds again once the failure has settled; issues: ${JSON.stringify(okBody(third).issues)}`);
      assert.equal(third.headers["x-cache"], "MISS", "nothing was cached or remembered");
      assert.equal(api.countCalls(`device:${SPE[0]}`), 2, "two builds in all");
      const fourth = await postResolve(s.base, spe24("req-24-next-4"));
      assert.equal(fourth.headers["x-cache"], "HIT");
    } finally {
      api.holding = false;
      api.release();
      await s.close();
    }
  });
});

describe("issue 24: the real client over the resolver: which failure of Episteme gives which code", () => {
  const CASES: Array<{ name: string; plan: (label: string, n: number) => Plan; code: "kp-failed" | "kp-unavailable"; logged: string }> = [
    { name: "a refused connection on every try", plan: () => "refuse", code: "kp-failed", logged: "UPSTREAM_UNAVAILABLE" },
    { name: "a 502 on every try", plan: () => 502, code: "kp-failed", logged: "UPSTREAM_UNAVAILABLE" },
    { name: "a 503 on every try", plan: () => 503, code: "kp-failed", logged: "UPSTREAM_UNAVAILABLE" },
    { name: "a 504 on every try", plan: () => 504, code: "kp-failed", logged: "UPSTREAM_UNAVAILABLE" },
    { name: "a mix of outage causes on the tries", plan: (_label, n) => (["refuse", 502, 503, 504] as const)[(n - 1) % 4] as Plan, code: "kp-failed", logged: "UPSTREAM_UNAVAILABLE" },
    { name: "a 429 on every try (Episteme is up and throttling the key)", plan: () => 429, code: "kp-unavailable", logged: "UPSTREAM_RATE_LIMITED" },
    { name: "a 503, then a 500 (mixed evidence)", plan: (_label, n) => (n === 1 ? 503 : 500), code: "kp-unavailable", logged: "UPSTREAM_ERROR" },
    { name: "a refused connection, then a call timeout", plan: (_label, n) => (n === 1 ? "refuse" : "timeout"), code: "kp-unavailable", logged: "UPSTREAM_TIMEOUT" },
    { name: "a 500", plan: () => 500, code: "kp-unavailable", logged: "UPSTREAM_ERROR" },
    { name: "a 404", plan: () => 404, code: "kp-unavailable", logged: "UPSTREAM_ERROR" },
    { name: "a 401", plan: () => 401, code: "kp-unavailable", logged: "UPSTREAM_AUTH" },
    { name: "a 403", plan: () => 403, code: "kp-unavailable", logged: "UPSTREAM_AUTH" },
    { name: "the 8 s call timeout", plan: () => "timeout", code: "kp-unavailable", logged: "UPSTREAM_TIMEOUT" },
    { name: "a reply that is not JSON", plan: () => "not-json", code: "kp-unavailable", logged: "UPSTREAM_BAD_JSON" },
  ];

  for (const c of CASES) {
    it(`${c.name}: ${c.code}, logged as ${c.logged}`, async () => {
      const { api } = speSite();
      const episteme = viaClient(api, { instantWaits: true });
      episteme.plan(c.plan);
      const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 5_000 });
      try {
        const body = okBody(await postResolve(s.base, spe24("req-24-client")));
        assertUnavailableCode(body, c.code, c.name);
        const warnings = s.logs.filter((entry) => entry.msg === "knowledge plane unavailable");
        assert.deepEqual(warnings.map((entry) => entry.code), [c.logged], "the failure is logged once, by the adapter's own code");
      } finally {
        await s.close();
      }
    });
  }

  it("a refused connection on the first try, then recovery on a later try: the normal answer, never kp-failed", async () => {
    const { api } = speSite();
    const episteme = viaClient(api, { instantWaits: true });
    episteme.plan((_label, n) => (n === 1 ? "refuse" : "serve"));
    const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 5_000 });
    try {
      const body = okBody(await postResolve(s.base, spe24("req-24-recover")));
      assert.equal(body.status, "ok", `issues: ${JSON.stringify(body.issues)}`);
      assert.equal(body.issues, undefined, "no issue at all, so no kp-failed");
      assert.deepEqual(s.logs.filter((entry) => entry.msg === "knowledge plane unavailable"), []);
    } finally {
      await s.close();
    }
  });

  it("a 503 on every try while the caller's budget runs out first: still-resolving, not kp-failed (row 8 before row 1)", async () => {
    const { api } = speSite();
    const episteme = viaClient(api); // the client's waits are held, so the tries cannot end inside the budget
    episteme.plan(() => 503);
    const s = await startAdapter({ api: episteme.client, now: () => NOW, budgetMs: 150, buildLifetimeMs: 5_000 });
    try {
      const body = okBody(await postResolve(s.base, spe24("req-24-race")));
      assertUnavailable(body, STILL_RESOLVING_TEXT, "the tries had not ended when the budget did", "still-resolving");
    } finally {
      episteme.endWaits();
      await s.close();
    }
  });
});

describe("issue 24, rule: every other code gives kp-unavailable, a code added later included", () => {
  /** The codes of the log allowlist, as errors.ts lists them. */
  function allowlist(): string[] {
    const source = readFileSync(new URL("../src/errors.ts", import.meta.url), "utf8");
    const block = /ADAPTER_CODES[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1] ?? "";
    return [...block.matchAll(/"([A-Z][A-Z_]*)"/g)].map((match) => String(match[1]));
  }

  it("the allowlist holds the new internal code UPSTREAM_UNAVAILABLE, so a log line can name it", () => {
    const codes = allowlist();
    assert.ok(codes.length >= 20 && codes.includes("UPSTREAM_UNREACHABLE"), `the allowlist was read: ${JSON.stringify(codes)}`);
    assert.ok(codes.includes("UPSTREAM_UNAVAILABLE"), "UPSTREAM_UNAVAILABLE is added to the log allowlist");
    assert.equal(loggableCode("UPSTREAM_UNAVAILABLE"), "UPSTREAM_UNAVAILABLE");
    for (const code of codes) assert.equal(loggableCode(code), code, `${code} is loggable`);
  });

  it("run over every code of the allowlist: only UPSTREAM_UNAVAILABLE gives kp-failed, and every other code gives kp-unavailable", async () => {
    // OVER_BUDGET is classified by what the caller was waiting on: the row 8 and row 9 tests above run it through a real budget
    for (const code of allowlist().filter((each) => each !== "OVER_BUDGET")) {
      const { api } = speSite();
      api.failWith(upstream(code, `A fixed message of the adapter for ${code}.`, 502));
      const s = await startAdapter({ api, now: () => NOW });
      try {
        const body = okBody(await postResolve(s.base, spe24(`req-24-code-${code.toLowerCase()}`)));
        assertUnavailableCode(body, code === "UPSTREAM_UNAVAILABLE" ? "kp-failed" : "kp-unavailable", `a build that fails with ${code}`);
      } finally {
        await s.close();
      }
    }
  });

  it("a code the adapter does not list gives kp-unavailable too, so a new failure never earns a fast trip by default", async () => {
    const { api } = speSite();
    api.failWith(upstream("SOME_FUTURE_FAILURE", "A fixed message.", 503));
    const s = await startAdapter({ api, now: () => NOW });
    try {
      assertUnavailableCode(okBody(await postResolve(s.base, spe24("req-24-future"))), "kp-unavailable", "an unknown code");
    } finally {
      await s.close();
    }
  });
});

describe("issue 24, row 16: response-too-large keeps its own code and replaces the whole issue list", () => {
  const SCENARIOS: Array<{ code: string; prepare: (api: FakeApi) => void; budgetMs: number }> = [
    { code: "kp-failed", prepare: (api) => api.failWith(upstream("UPSTREAM_UNAVAILABLE", "Episteme answered HTTP 503.")), budgetMs: 5_000 },
    { code: "still-resolving", prepare: (api) => void (api.holding = true), budgetMs: 100 },
    { code: "kp-unavailable", prepare: (api) => api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme.")), budgetMs: 5_000 },
  ];

  for (const scenario of SCENARIOS) {
    it(`an unavailable answer that would carry ${scenario.code} but is one byte over the cap: the one issue response-too-large, and neither new code`, async () => {
      /** One request to a fresh adapter whose Episteme is in this scenario; the cap is the adapter's decoded size cap. */
      const ask24 = async (maxResponseBytes: number) => {
        const { api } = speSite();
        scenario.prepare(api);
        const s = await startAdapter({ api, now: () => NOW, budgetMs: scenario.budgetMs, buildLifetimeMs: 2_000, maxResponseBytes });
        try {
          return await postResolve(s.base, spe24("req-24-big"));
        } finally {
          api.holding = false;
          api.release();
          await s.close();
        }
      };
      const whole = await ask24(4_194_304);
      assertUnavailableCode(okBody(whole), scenario.code, "within the cap");

      const capped = await ask24(Buffer.byteLength(whole.text) - 1);
      const body = okBody(capped);
      assert.equal(body.status, "unavailable");
      assert.deepEqual((body.issues ?? []).map((issue) => issue.code), ["response-too-large"], "the one issue, which replaces the whole list");
      for (const code of ["kp-failed", "still-resolving", "kp-unavailable"]) {
        assert.ok(!capped.text.includes(code), `${code} is not carried beside response-too-large`);
      }
    });
  }
});
