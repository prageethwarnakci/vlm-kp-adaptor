// Shared helpers for the Intelligence Adapter Contract v1 tests: start the real server on port 0 over an in-memory
// Episteme, send raw HTTP (so the tests control Accept-Encoding and Content-Encoding exactly), build ResolveRequests,
// and read the resource tree of a ResolveResponse. The contract has one call, POST {endpoint}/knowledge, and no body
// names an operation (contract section 3, Call).
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { createServer } from "../src/server.ts";
import type { EpistemeApi } from "../src/types.ts";

/** The knowledge call: the binding endpoint `/intelligence/v1` plus `/knowledge` (contract section 3, Call). */
export const ROUTE = "/intelligence/v1/knowledge";
/** The binding endpoint itself, which no longer answers a call. */
export const OLD_ROUTE = "/intelligence/v1";
/** The data date the fake Episteme's /freshness reports. */
export const DATA_DATE = "2026-11-30";
export const CONFIG_ID = "vlm-box-migration-kp-v1";
/** RFC 3339 date-time, as the response schema's `format: date-time` requires. */
export const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const RFC3339_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/i;

/**
 * A strict RFC 3339 date-time check (section 5.6, leap years as in its appendix C): the day must be on the calendar,
 * the time and offset in range. Nothing rolls over. Stricter than RFC 3339 only in refusing a leap second, which the
 * adapter has no cause to emit.
 */
export function isRfc3339DateTime(value: string): boolean {
  const match = RFC3339_DATE_TIME.exec(value);
  if (!match) return false;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, offsetHour = 0, offsetMinute = 0] = match
    .slice(1)
    .map((part) => Number(part ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 59 && offsetHour <= 23 && offsetMinute <= 59
  );
}

const HARNESS_SEPARATOR = /t|\s/i;
const HARNESS_DATE = /^(\d\d\d\d)-(\d\d)-(\d\d)$/;
const HARNESS_TIME = /^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(z|([+-])(\d\d)(?::?(\d\d))?)?$/i;
const HARNESS_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isHarnessDate(text: string): boolean {
  const match = HARNESS_DATE.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month >= 1 && month <= 12 && day >= 1 && day <= (month === 2 && leap ? 29 : (HARNESS_DAYS[month] ?? 0));
}

function isHarnessTime(text: string): boolean {
  const match = HARNESS_TIME.exec(text);
  if (!match) return false;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3]);
  const zone = match[4];
  const sign = match[5] === "-" ? -1 : 1;
  const zoneHour = Number(match[6] ?? 0);
  const zoneMinute = Number(match[7] ?? 0);
  if (zoneHour > 23 || zoneMinute > 59 || !zone) return false;
  if (hour <= 23 && minute <= 59 && second < 60) return true;
  // a leap second: 23:59:60 in UTC, or the minute and hour before it, given the offset
  const utcMinute = minute - zoneMinute * sign;
  const utcHour = hour - zoneHour * sign - (utcMinute < 0 ? 1 : 0);
  return (utcHour === 23 || utcHour === -1) && (utcMinute === 59 || utcMinute === -1) && second < 61;
}

/**
 * The verdict of the platform conformance harness on `type: string` with `format: date-time`, which the response
 * schema sets on `kpVersion.generatedAt` and on `metrics.current.observedAt`. It mirrors the harness's `date-time`
 * format in its full mode, rule for rule, so it neither refuses what the harness accepts nor accepts what it refuses:
 * the date and the time are split at a `T`, a `t` or any white space (so a space between them is accepted, and so is
 * a lower-case `t` or `z`); the date must be on the calendar (a day of February 29 only in a leap year); the time takes
 * an offset of `Z`, `+hh`, `+hhmm` or `+hh:mm` (and none is refused), with an hour of 23 and a minute of 59 at most;
 * a second of 60 is a leap second only when it falls on 23:59 UTC, and a fraction is read as a number, so one long
 * enough to round up to 60 is a leap second too. Text that is not a string is refused, as `type: string` does.
 *
 * It is deliberately not the strict check above (isRfc3339DateTime): a check of a schema rule must not be stricter than
 * the validator that applies the schema. The opt-in harness test in context-failure-injection.test.ts compares the two
 * on every value of DATE_TIME_SAMPLES (context-helpers.ts), so they cannot drift apart unseen.
 */
export function isHarnessDateTime(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parts = value.split(HARNESS_SEPARATOR);
  return parts.length === 2 && isHarnessDate(parts[0] ?? "") && isHarnessTime(parts[1] ?? "");
}

// ---------------------------------------------------------------------------------------------------------------
// The adapter under test
// ---------------------------------------------------------------------------------------------------------------

export interface AdapterOptions {
  api: EpistemeApi;
  /** When set, POST /intelligence/v1/knowledge needs `Authorization: Bearer <token>`. */
  token?: string;
  /** The result-cache TTL; also the answer's kpVersion.validForSeconds. */
  cacheTtlMs?: number;
  /** The adapter's clock: generation times and cache ages. */
  now?: () => Date;
  /** True once the adapter is shutting down: GET /ready then answers 503. */
  isShuttingDown?: () => boolean;
  /** How long a resolve may wait for Episteme; once it runs out, the caller is answered `unavailable`. */
  budgetMs?: number;
  /**
   * How long a build may run in all, carrying on in the background after its callers' budgets run out; then it is
   * aborted, with every Episteme call it holds or queues (default 30,000).
   */
  buildLifetimeMs?: number;
  /** The most distinct builds in flight at once; a new pair beyond it is answered `unavailable` at once. */
  maxBuilds?: number;
  /** The decoded size cap of an answer, in bytes (default 4,194,304). */
  maxResponseBytes?: number;
}

export interface RunningAdapter {
  base: string;
  logs: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

/** The one place the tests wire the server: the real `createServer`, on 127.0.0.1 and port 0. */
export async function startAdapter(options: AdapterOptions): Promise<RunningAdapter> {
  const logs: Array<Record<string, unknown>> = [];
  const server = createServer({
    api: options.api,
    cacheTtlMs: options.cacheTtlMs ?? 600_000,
    token: options.token,
    log: (entry) => logs.push(entry),
    now: options.now,
    isShuttingDown: options.isShuttingDown,
    budgetMs: options.budgetMs,
    // new optional deps these tests pin on ServerDeps
    maxBuilds: options.maxBuilds,
    maxResponseBytes: options.maxResponseBytes,
    buildLifetimeMs: options.buildLifetimeMs,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, logs, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

// ---------------------------------------------------------------------------------------------------------------
// Waiting, bounded: a deadline only ever turns a hang into a failure, never decides a pass
// ---------------------------------------------------------------------------------------------------------------

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const TIMED_OUT = Symbol("timed out");

/** The work's result, or TIMED_OUT once `ms` has passed. */
export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** True as soon as `condition` holds; false if it still does not after `ms`. */
export async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= until) return false;
    await delay(5);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Raw HTTP
// ---------------------------------------------------------------------------------------------------------------

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The body bytes as sent on the wire. */
  raw: Buffer;
  /** The body as text, gunzipped when the reply says `Content-Encoding: gzip`. */
  text: string;
}

export interface SendInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** One HTTP call with no default headers: unlike fetch, nothing asks for gzip unless the test does. */
export function send(base: string, path: string, init: SendInit = {}): Promise<Reply> {
  const body = init.body === undefined ? undefined : Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(path, base),
      {
        method: init.method ?? "GET",
        agent: false,
        headers: { ...(body ? { "content-length": String(body.length) } : {}), ...init.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          try {
            const decoded = res.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
            resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, text: decoded.toString("utf8") });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export interface PostOptions {
  /** Send the body gzip-compressed with `Content-Encoding: gzip`. */
  gzip?: boolean;
  /** Send `Accept-Encoding: gzip`. */
  acceptGzip?: boolean;
  token?: string;
  headers?: Record<string, string>;
}

/** POST a body (an object, sent as JSON) to /intelligence/v1/knowledge. */
export function postResolve(base: string, body: unknown, options: PostOptions = {}): Promise<Reply> {
  const json = Buffer.from(JSON.stringify(body));
  const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
  if (options.gzip) headers["content-encoding"] = "gzip";
  if (options.acceptGzip) headers["accept-encoding"] = "gzip";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  return send(base, ROUTE, { method: "POST", headers, body: options.gzip ? gzipSync(json) : json });
}

/** Asserts HTTP 200 with a JSON body and returns the parsed ResolveResponse. */
export function okBody(reply: Reply): ResolveResponseBody {
  assert.equal(reply.status, 200, `expected HTTP 200 from POST ${ROUTE}, got ${reply.status}: ${reply.text.slice(0, 160)}`);
  assert.match(String(reply.headers["content-type"]), /^application\/json/);
  return JSON.parse(reply.text) as ResolveResponseBody;
}

export interface Problem {
  status?: unknown;
  title?: unknown;
  code?: unknown;
  detail?: unknown;
}

/** Asserts an `application/problem+json` reply with this HTTP status and returns the parsed problem. */
export function assertProblem(reply: Reply, status: number): Problem {
  assert.equal(reply.status, status, `expected HTTP ${status}, got ${reply.status}: ${reply.text.slice(0, 160)}`);
  assert.match(String(reply.headers["content-type"]), /^application\/problem\+json/);
  const body = JSON.parse(reply.text) as Problem;
  assert.equal(body.status, status);
  assert.equal(typeof body.title, "string");
  return body;
}

// ---------------------------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------------------------

/** The request identity every response echoes; there is no operation member (contract section 3). */
export interface Identity {
  requestId: string;
  correlationId: string;
  specKey: string;
  intentSpecification: { id: string; version: string; major: number };
  intentId: string;
  intentVersion: string;
}

export const ECHO_FIELDS = [
  "requestId",
  "correlationId",
  "specKey",
  "intentSpecification",
  "intentId",
  "intentVersion",
] as const;

export interface ResolveRequestBody extends Identity {
  purpose: string;
  scope: { entities: Array<Record<string, unknown>> };
  knowledgeRequired: string[];
  freshness: { mode: "cached-ok" | "fresh-required"; maxAgeSeconds: Record<string, number> };
  limits: { maxCandidates: number };
}

export interface RequestOptions {
  requestId?: string;
  correlationId?: string;
  maxCandidates?: number;
  mode?: "cached-ok" | "fresh-required";
  maxAgeSeconds?: number;
}

export function identity(options: { requestId?: string; correlationId?: string } = {}): Identity {
  return {
    requestId: options.requestId ?? "req-vlm-001",
    correlationId: options.correlationId ?? "corr-vlm-001",
    specKey: "box-migration-spec",
    intentSpecification: { id: "ispec-boxmig-001", version: "1.1", major: 1 },
    intentId: "INT-BOXMIG-2026-001",
    intentVersion: "v1",
  };
}

/** A valid ResolveRequest, with no operation member, whose single device-pair entity has these boxes as members. */
export function resolveRequest(boxes: readonly string[], options: RequestOptions = {}): ResolveRequestBody {
  return {
    ...identity(options),
    purpose: "network-device-migration",
    scope: {
      entities: [{ ref: "s1", kind: "device-pair", role: "migration-source", members: boxes.map((id) => ({ id })) }],
    },
    knowledgeRequired: ["services-on-ports", "containment", "current-performance", "profile"],
    freshness: { mode: options.mode ?? "fresh-required", maxAgeSeconds: { default: options.maxAgeSeconds ?? 60 } },
    limits: { maxCandidates: options.maxCandidates ?? 500 },
  };
}

/** One device-pair entity in the contract's `members` form (section 4, scope.entities). */
export function pairEntity(ref: string, boxes: readonly string[], role = "migration-source"): Record<string, unknown> {
  return { ref, kind: "device-pair", role, members: boxes.map((id) => ({ id })) };
}

/** One location entity given by `term`: an entity kind this adapter does not ground. */
export function locationEntity(ref: string, term = "Northcote", role = "service-location"): Record<string, unknown> {
  return { ref, kind: "location", role, term };
}

/** A valid ResolveRequest, with no operation member, whose scope holds exactly these entities, in this order. */
export function resolveRequestFor(entities: Array<Record<string, unknown>>, options: RequestOptions = {}): ResolveRequestBody {
  return { ...resolveRequest([], options), scope: { entities } };
}

// ---------------------------------------------------------------------------------------------------------------
// Responses and the resource tree
// ---------------------------------------------------------------------------------------------------------------

export interface ResourceNode {
  resourceId: string;
  resourceType: string;
  resourceClass?: string;
  roles?: string[];
  attributes?: Record<string, unknown>;
  metrics?: { current?: { observedAt?: string; values?: Record<string, unknown> } } & Record<string, unknown>;
  relationships?: Array<{ type: string; resourceId: string }>;
  contains?: ResourceNode[];
}

export interface Profile {
  resourceTypes?: Record<string, unknown>;
  roles?: Record<string, unknown>;
  targetNames?: Record<string, unknown>;
  relationshipTypes?: Record<string, { meaning?: unknown; description?: unknown }>;
}

export interface ResolveResponseBody extends Partial<Identity> {
  status?: string;
  completeness?: string;
  kpVersion?: { configId?: unknown; version?: unknown; generatedAt?: unknown; validForSeconds?: unknown };
  entities?: Array<{
    ref?: string;
    resolution?: string;
    matchedBy?: string;
    members?: Array<{ id?: string; resolution?: string }>;
  }>;
  unresolved?: Array<{ ref?: string; enrichmentHints?: string[] }>;
  issues?: Array<{ code?: string; severity?: string; ref?: string; id?: string; message?: string }>;
  knowledge?: { profile?: Profile; resources?: ResourceNode[] };
}

/** The echo fields of a request or response. */
export function echoOf(body: object): Record<string, unknown> {
  const record = body as Record<string, unknown>;
  return Object.fromEntries(ECHO_FIELDS.map((field) => [field, record[field]]));
}

export interface Placed {
  node: ResourceNode;
  parent: ResourceNode | undefined;
}

/** Every node of the tree, depth first, each with the node whose contains[] holds it. */
export function placedNodes(body: ResolveResponseBody): Placed[] {
  const out: Placed[] = [];
  const visit = (nodes: readonly ResourceNode[] | undefined, parent: ResourceNode | undefined): void => {
    for (const node of nodes ?? []) {
      out.push({ node, parent });
      visit(node.contains, node);
    }
  };
  visit(body.knowledge?.resources, undefined);
  return out;
}

export const allNodes = (body: ResolveResponseBody): ResourceNode[] => placedNodes(body).map((p) => p.node);
export const nodeCount = (body: ResolveResponseBody): number => placedNodes(body).length;
export const topLevel = (body: ResolveResponseBody): ResourceNode[] => body.knowledge?.resources ?? [];
export const ofType = (body: ResolveResponseBody, type: string): ResourceNode[] =>
  allNodes(body).filter((n) => n.resourceType === type);
export const withRole = (body: ResolveResponseBody, role: string): ResourceNode[] =>
  allNodes(body).filter((n) => n.roles?.includes(role));
export const idsOf = (nodes: readonly ResourceNode[]): string[] => nodes.map((n) => n.resourceId).sort();

export function nodeById(body: ResolveResponseBody, id: string): ResourceNode {
  const found = allNodes(body).find((n) => n.resourceId === id);
  assert.ok(found, `the response has no node ${id}`);
  return found;
}

/** The resourceIds a node links to with relationships of this type, sorted. */
export const linksOf = (node: ResourceNode, type: string): string[] =>
  (node.relationships ?? []).filter((r) => r.type === type).map((r) => r.resourceId).sort();

export const currentValues = (node: ResourceNode): Record<string, unknown> => node.metrics?.current?.values ?? {};

/**
 * The tree rules of contract section 4 and the brief's "every node once": a resourceId repeated, a containment link
 * (a relationship whose type means "containment" in the profile) that names no node of the response, or a node that is
 * its own container through nesting and containment links. Empty when the tree is whole.
 */
export function treeProblems(body: ResolveResponseBody): string[] {
  const problems: string[] = [];
  const placed = placedNodes(body);
  const counts = new Map<string, number>();
  for (const { node } of placed) counts.set(node.resourceId, (counts.get(node.resourceId) ?? 0) + 1);
  for (const [id, n] of counts) if (n > 1) problems.push(`${id} appears ${n} times`);

  const containment = new Set(
    Object.entries(body.knowledge?.profile?.relationshipTypes ?? {})
      .filter(([, type]) => type.meaning === "containment")
      .map(([name]) => name),
  );
  const containers = new Map<string, Set<string>>();
  for (const { node, parent } of placed) {
    const set = containers.get(node.resourceId) ?? new Set<string>();
    containers.set(node.resourceId, set);
    if (parent) set.add(parent.resourceId);
    for (const r of node.relationships ?? []) {
      if (!containment.has(r.type)) continue;
      if (counts.has(r.resourceId)) set.add(r.resourceId);
      else problems.push(`${node.resourceId} ${r.type} ${r.resourceId}, which is not a node of the response`);
    }
  }

  const state = new Map<string, "open" | "done">();
  const visit = (id: string, path: readonly string[]): void => {
    const seen = state.get(id);
    if (seen === "done") return;
    if (seen === "open") {
      problems.push(`containment cycle: ${[...path, id].join(" > ")}`);
      return;
    }
    state.set(id, "open");
    for (const container of containers.get(id) ?? []) visit(container, [...path, id]);
    state.set(id, "done");
  };
  for (const id of counts.keys()) visit(id, []);
  return problems;
}

/** Resource types, roles and relationship types used by nodes but not declared in knowledge.profile. */
export function undeclaredVocabulary(body: ResolveResponseBody): string[] {
  const profile = body.knowledge?.profile ?? {};
  const out: string[] = [];
  for (const node of allNodes(body)) {
    if (!Object.hasOwn(profile.resourceTypes ?? {}, node.resourceType)) out.push(`resourceType ${node.resourceType}`);
    for (const role of node.roles ?? []) if (!Object.hasOwn(profile.roles ?? {}, role)) out.push(`role ${role}`);
    for (const r of node.relationships ?? []) {
      if (!Object.hasOwn(profile.relationshipTypes ?? {}, r.type)) out.push(`relationship type ${r.type}`);
    }
  }
  return [...new Set(out)];
}
