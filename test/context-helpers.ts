// Shared by the tests of the context path (issue 14): a request that carries the intent's `context`, with or without
// `scope`. It builds those requests, asks the real server over the in-memory Episteme, and checks an answer in process
// against part of the response schema and of the platform harness's rules: the identity echo, the entity results, hints
// and issues, `kpVersion` and its date-time, the resource nodes' text bounds and `observedAt`, an entity result only for
// a scope entity (none at all with no scope entities), an issue whose `ref` is optional, and the answers that carry no
// knowledge. That check is partial; the platform harness is the full one (conformance-harness.ts, run opt-in by
// contract-conformance.test.ts and context-failure-injection.test.ts). The scope-only answers are pinned elsewhere
// (one-pair-characterisation.test.ts, contract-entities.test.ts).
import assert from "node:assert/strict";
import type { EpistemeApi } from "../src/types.ts";
import {
  type AdapterOptions,
  allNodes,
  echoOf,
  isHarnessDateTime,
  okBody,
  postResolve,
  type PostOptions,
  type Reply,
  type RequestOptions,
  type ResolveRequestBody,
  type ResolveResponseBody,
  type ResourceNode,
  resolveRequest,
  startAdapter,
  treeProblems,
  undeclaredVocabulary,
  waitFor,
} from "./contract-helpers.ts";
import { FakeApi, IN_SERVICE, lpeSite, spe, speSite, thing } from "./helpers.ts";
import { NOW } from "./one-pair-answers.ts";

export { NOW };

/** The pairs of the fake sites: two old SPEs at S3NR, two old ASR 9010s at S1SO. Fictional names only. */
export const SPE = ["S3NR-SPE-201", "S3NR-SPE-202"] as const;
export const ASR = ["S1SO-E-701", "S1SO-E-702"] as const;
/** A box the fake Episteme does not hold. */
export const MISSING = "S3NR-SPE-299";

export type Entity = Record<string, unknown>;
export type Pair = readonly [string, string];

// ---------------------------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------------------------

/** A ResolveRequest of the context path: `context` always, `scope` only when the request gives entities. */
export interface ContextRequestBody extends Omit<ResolveRequestBody, "scope"> {
  scope?: unknown;
  context?: unknown;
}

export interface ContextRequestOptions extends RequestOptions {
  /** `scope.entities`; no `scope` member at all when absent. */
  entities?: Entity[];
}

/** A valid request with this `context` and, when `options.entities` is given, this `scope`. */
export function contextRequest(context: unknown, options: ContextRequestOptions = {}): ContextRequestBody {
  const { scope: _scope, ...base } = resolveRequest([], options);
  return { ...base, ...(options.entities === undefined ? {} : { scope: { entities: options.entities } }), context };
}

/**
 * The `context` of a box-migration intent: the one named pair under `constraints.boxPairs`, as the contract's Appendix C
 * has it (`{ "pair-1": ["box-1", "box-2"] }`). The pairs are named `pair-1`, `pair-2` and so on. One pair, the common
 * call, is the valid form; several pairs make an object of several members, which the adapter answers 400, so a test
 * that still passes several pairs fails loudly.
 */
export function pairsContext(...pairs: ReadonlyArray<readonly unknown[]>): { constraints: { boxPairs: Record<string, unknown[]> } } {
  return { constraints: { boxPairs: Object.fromEntries(pairs.map((pair, i) => [`pair-${i + 1}`, [...pair]])) } };
}

/** The `context` with this one pair under a chosen name: a boundary name, or a marker the tests look for in every answer. */
export function namedPairContext(name: string, pair: readonly unknown[]): { constraints: { boxPairs: Record<string, unknown[]> } } {
  return { constraints: { boxPairs: { [name]: [...pair] } } };
}

/** The `context` with `boxPairs` as a list of pairs, the form of box-migration v2.0.0, which the adapter answers 400. */
export function listContext(...pairs: ReadonlyArray<readonly unknown[]>): { constraints: { boxPairs: unknown[][] } } {
  return { constraints: { boxPairs: pairs.map((pair) => [...pair]) } };
}

/** A request with exactly these pairs in its `context` (named `pair-1`, `pair-2`, ...) and no scope. */
export const contextOnly = (pairs: ReadonlyArray<readonly unknown[]>, options: ContextRequestOptions = {}): ContextRequestBody =>
  contextRequest(pairsContext(...pairs), options);

// ---------------------------------------------------------------------------------------------------------------
// Fake sites
// ---------------------------------------------------------------------------------------------------------------

/** The SPE site and the ASR 9010 site in one fake Episteme, so two real pairs can be named in one request. */
export function twoSites(): FakeApi {
  const api = new FakeApi();
  speSite(api);
  lpeSite(api);
  return api;
}

/** `count` sites of two old SPEs each, with no services, so a build of one pair takes seven small calls. */
export function manySites(count: number, api: FakeApi = new FakeApi()): { api: FakeApi; pairs: Array<[string, string]> } {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < count; i++) {
    const tag = `Z${String(i).padStart(3, "0")}`;
    const a = spe(`sha256:${String(i).padStart(4, "0")}aa01`, `${tag}-SPE-201`, IN_SERVICE);
    const b = spe(`sha256:${String(i).padStart(4, "0")}aa02`, `${tag}-SPE-202`, IN_SERVICE);
    const node = thing(`sha256:${String(i).padStart(4, "0")}aa03`, "NodeCode", tag);
    api.addDevice(a);
    api.addDevice(b);
    api.link(a, "NodeCode", [node]);
    api.link(b, "NodeCode", [node]);
    api.link(node, "Device", [a, b]);
    pairs.push([a.name, b.name]);
  }
  return { api, pairs };
}

// ---------------------------------------------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------------------------------------------

export interface Posted {
  reply: Reply;
  logs: Array<Record<string, unknown>>;
}

export type AdapterSettings = Omit<AdapterOptions, "api">;

/** One request to a fresh adapter over `api` with the pinned clock; the reply is whatever the adapter sent. */
export async function post(api: EpistemeApi, request: unknown, settings: AdapterSettings = {}, send: PostOptions = {}): Promise<Posted> {
  const s = await startAdapter({ api, now: () => NOW, ...settings });
  try {
    return { reply: await postResolve(s.base, request, send), logs: s.logs };
  } finally {
    await s.close();
  }
}

export interface Asked extends Posted {
  api: FakeApi;
  request: ContextRequestBody;
  body: ResolveResponseBody;
}

/** One request to a fresh adapter over `api`; the answer must be HTTP 200 with a JSON body. */
export async function ask(api: FakeApi, request: ContextRequestBody, settings: AdapterSettings = {}): Promise<Asked> {
  const posted = await post(api, request, settings);
  return { ...posted, api, request, body: okBody(posted.reply) };
}

export const xCacheOf = (answer: { reply: Reply }): string | undefined => {
  const header = answer.reply.headers["x-cache"];
  return typeof header === "string" ? header : undefined;
};

/** A clock that counts how often the adapter reads it: a request that reaches the resolver reads it, so a test can tell. */
export function countingClock(): { now: () => Date; reads: () => number } {
  let reads = 0;
  return {
    now: () => {
      reads++;
      return NOW;
    },
    reads: () => reads,
  };
}

/** One turn of the event loop: every promise already resolved has run its continuations. Not a delay. */
export const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A pending request, with a flag that turns true once it settles. */
export interface Tracked {
  reply: Promise<Reply>;
  settled: () => boolean;
}

export function tracked(reply: Promise<Reply>): Tracked {
  let done = false;
  const settle = () => {
    done = true;
  };
  reply.then(settle, settle);
  return { reply, settled: () => done };
}

/**
 * Waits until the fake holds `count` calls, which means the request started a build, and names how the request was
 * answered if it was answered first (a request the adapter cannot read is answered at once). A deadline only turns a
 * hang into a failure.
 */
export async function untilBuilding(api: FakeApi, request: Tracked, count = 2): Promise<void> {
  await waitFor(() => api.heldCount >= count || request.settled(), 2_000);
  if (request.settled()) {
    const reply = await request.reply;
    assert.fail(`the request was answered at once instead of starting a build: HTTP ${reply.status} ${reply.text.slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What an answer must look like
// ---------------------------------------------------------------------------------------------------------------

/** Contract section 5: the envelope status is the most severe outcome, in this order. */
const SEVERITY_ORDER = ["unavailable", "stale", "not-found", "ambiguous", "needs-enrichment", "partial", "pending", "ok"];
/** The issue codes the platform harness reads as a degraded answer (RESP_STATUS_SEVERITY). */
const DEGRADING = new Set(["truncated", "unsupported-knowledge", "part-unavailable", "stale"]);
const RESOLUTIONS = new Set(["resolved", "ambiguous", "not-found", "needs-enrichment"]);
const SEVERITIES = new Set(["info", "warning", "error"]);
/** The schema's maxLength counts Unicode characters (code points), not UTF-16 units. */
const codePoints = (value: string): number => [...value].length;
const isText = (value: unknown, max = 256): boolean => typeof value === "string" && codePoints(value) >= 1 && codePoints(value) <= max;

/** The refs of the request's scope entities, in request order; none for a request with no scope. */
export function scopeRefs(request: ContextRequestBody): string[] {
  const scope = request.scope as { entities?: Entity[] } | undefined;
  return (scope?.entities ?? []).map((entity) => String(entity.ref));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The schema's `plainText`: any text of at most 512 characters. */
const isPlainText = (value: unknown): boolean => typeof value === "string" && codePoints(value) <= 512;
/** The schema's `numbers`: an object whose every value is a number. */
const isNumbers = (value: unknown): boolean => isObject(value) && Object.values(value).every((n) => typeof n === "number");
/**
 * The schema's `type: string` with `format: date-time`, as the platform harness decides it (isHarnessDateTime in
 * contract-helpers.ts mirrors its `date-time` format): not stricter than the harness, so it takes what the harness takes,
 * a leap second and a space between the date and the time included.
 */
const isDateTime = (value: unknown): boolean => isHarnessDateTime(value);
const shown = (value: unknown): string => JSON.stringify(value)?.slice(0, 60) ?? String(value);

/** `kpVersion` as the schema has it: configId, version, generatedAt and validForSeconds, all required. */
function kpVersionProblems(kpVersion: unknown): string[] {
  if (!isObject(kpVersion)) return ["kpVersion is not an object"];
  const out: string[] = [];
  for (const member of ["configId", "version", "generatedAt", "validForSeconds"]) {
    if (!Object.hasOwn(kpVersion, member)) out.push(`kpVersion.${member} is missing`);
  }
  for (const member of ["configId", "version"]) {
    if (Object.hasOwn(kpVersion, member) && !isText(kpVersion[member])) out.push(`kpVersion.${member} is not text of 1 to 256 characters`);
  }
  const { generatedAt, validForSeconds } = kpVersion;
  if (Object.hasOwn(kpVersion, "generatedAt") && !isDateTime(generatedAt)) out.push(`kpVersion.generatedAt is not an RFC 3339 date-time: ${shown(generatedAt)}`);
  if (Object.hasOwn(kpVersion, "validForSeconds") && !(typeof validForSeconds === "number" && Number.isInteger(validForSeconds) && validForSeconds >= 0)) {
    out.push(`kpVersion.validForSeconds is not an integer of 0 or more: ${shown(validForSeconds)}`);
  }
  return out;
}

/** The members of one entity result that the schema bounds, beyond the ref, resolution and members checked inline. */
function entityProblems(entity: object, at: string): string[] {
  const record = entity as Record<string, unknown>;
  const out: string[] = [];
  for (const member of ["id", "displayName"]) {
    if (Object.hasOwn(record, member) && !isText(record[member])) out.push(`${at}.${member} is not text of 1 to 256 characters`);
  }
  if (Object.hasOwn(record, "matchedBy") && record.matchedBy !== "alias" && record.matchedBy !== "id") out.push(`${at}.matchedBy is ${shown(record.matchedBy)}`);
  if (Object.hasOwn(record, "members") && !Array.isArray(record.members)) out.push(`${at}.members is not a list`);
  if (Object.hasOwn(record, "candidates")) {
    if (!Array.isArray(record.candidates)) out.push(`${at}.candidates is not a list`);
    else {
      record.candidates.forEach((candidate: unknown, j) => {
        if (!isObject(candidate) || !isText(candidate.id)) out.push(`${at}.candidates[${j}].id is not text of 1 to 256 characters`);
        else if (Object.hasOwn(candidate, "displayName") && !isText(candidate.displayName)) out.push(`${at}.candidates[${j}].displayName is not text of 1 to 256 characters`);
      });
    }
  }
  return out;
}

/** The text bounds, numbers and `observedAt` of the resource nodes, at any depth. */
function nodeProblems(body: ResolveResponseBody): string[] {
  const out: string[] = [];
  allNodes(body).forEach((node, i) => {
    const record = node as unknown as Record<string, unknown>;
    const at = `node ${i} (${shown(node.resourceId)})`;
    for (const member of ["resourceId", "resourceType"]) {
      if (!isText(record[member])) out.push(`${at}.${member} is not text of 1 to 256 characters`);
    }
    if (Object.hasOwn(record, "resourceClass") && !isText(record.resourceClass)) out.push(`${at}.resourceClass is not text of 1 to 256 characters`);
    if (Object.hasOwn(record, "roles") && !(Array.isArray(record.roles) && record.roles.every((role) => isText(role)))) out.push(`${at}.roles is not a list of text`);
    if (Object.hasOwn(record, "attributes") && !(isObject(record.attributes) && Object.values(record.attributes).every(isPlainText))) {
      out.push(`${at}.attributes holds a value that is not text of at most 512 characters`);
    }
    if (Object.hasOwn(record, "sla") && !isNumbers(record.sla)) out.push(`${at}.sla is not a map of numbers`);
    (node.relationships ?? []).forEach((link, j) => {
      if (!isText(link.type) || !isText(link.resourceId)) out.push(`${at}.relationships[${j}] has a type or resourceId that is not text of 1 to 256 characters`);
    });
    const current = node.metrics?.current;
    if (current !== undefined) {
      if (!isDateTime(current.observedAt)) out.push(`${at}.metrics.current.observedAt is not an RFC 3339 date-time: ${shown(current.observedAt)}`);
      if (!isNumbers(current.values)) out.push(`${at}.metrics.current.values is not a map of numbers`);
    }
  });
  return out;
}

/** The descriptions and meanings of the profile, which the schema bounds at 512 characters. */
function profileProblems(profile: unknown): string[] {
  if (!isObject(profile)) return [];
  const out: string[] = [];
  for (const member of ["resourceTypes", "roles", "targetNames"]) {
    const map = profile[member];
    if (map !== undefined && !(isObject(map) && Object.values(map).every(isPlainText))) out.push(`profile.${member} holds a description that is not text of at most 512 characters`);
  }
  const types = profile.relationshipTypes;
  if (types !== undefined && !isObject(types)) out.push("profile.relationshipTypes is not an object");
  for (const [name, type] of Object.entries(isObject(types) ? types : {})) {
    if (!isObject(type) || !isText(type.meaning, 512)) {
      out.push(`profile.relationshipTypes.${name}.meaning is not text of 1 to 512 characters`);
    } else if (Object.hasOwn(type, "description") && !isPlainText(type.description)) {
      out.push(`profile.relationshipTypes.${name}.description is not text of at most 512 characters`);
    }
  }
  return out;
}

/**
 * A PARTIAL in-process check of an answer against the response schema (contract v1) and the platform harness's rules
 * for what the context path writes. It is not a schema validator: the repo has none and takes no dependency for one.
 * Checked here: the identity echoed, no `operation` or `contractVersion` member; the entity results (ref, resolution,
 * members, id, displayName, matchedBy, candidates), hints and issues (an issue's `ref`, when it has one, names a scope
 * entity); which statuses carry `kpVersion` and `knowledge`; `kpVersion` itself, its four required members and
 * `generatedAt` as a date-time; for an `ok` answer, `knowledge.resources`; the text bounds, numbers and
 * `metrics.current.observedAt` of the resource nodes (a date-time); the profile's description bounds; and the two cross-rules about
 * truncated and degraded answers. The date-time rule is the harness's own, not a stricter one: `kpVersion.generatedAt` and
 * `observedAt` are judged by isHarnessDateTime, which gives the verdict of the harness's `date-time` format on every input
 * (the opt-in test in context-failure-injection.test.ts compares the two). Not checked: `intentSpecification` beyond the echo, `targetReferences`, historical and
 * benchmark readings, `classSla`, unknown members, and every other keyword of the schema. The platform harness is the full
 * check (conformance-harness.ts); an answer is judged by it only in the opt-in tests that capture it. Empty when the
 * answer fits the rules checked here.
 */
export function schemaProblems(body: ResolveResponseBody, request: ContextRequestBody): string[] {
  const out: string[] = [];
  const refs = new Set(scopeRefs(request));
  if (JSON.stringify(echoOf(body)) !== JSON.stringify(echoOf(request))) out.push("the identity is not echoed");
  for (const member of ["operation", "contractVersion"]) {
    if (Object.hasOwn(body, member)) out.push(`the answer has a ${member} member`);
  }
  if (!isText(body.status, 32)) out.push("status is not text of 1 to 32 characters");
  (body.entities ?? []).forEach((entity, i) => {
    if (!isText(entity.ref)) out.push(`entities[${i}].ref is not text of 1 to 256 characters`);
    if (!refs.has(String(entity.ref))) out.push(`entities[${i}].ref ${String(entity.ref)} names no scope entity`);
    if (!RESOLUTIONS.has(String(entity.resolution))) out.push(`entities[${i}].resolution is ${String(entity.resolution)}`);
    out.push(...entityProblems(entity, `entities[${i}]`));
    (Array.isArray(entity.members) ? entity.members : []).forEach((member, j) => {
      if (!isText(member.id)) out.push(`entities[${i}].members[${j}].id is not text of 1 to 256 characters`);
      if (!RESOLUTIONS.has(String(member.resolution))) out.push(`entities[${i}].members[${j}].resolution is ${String(member.resolution)}`);
    });
  });
  (body.unresolved ?? []).forEach((item, i) => {
    if (!refs.has(String(item.ref))) out.push(`unresolved[${i}].ref names no scope entity`);
    if (!Array.isArray(item.enrichmentHints) || item.enrichmentHints.length === 0 || !item.enrichmentHints.every((h) => isText(h, 512))) {
      out.push(`unresolved[${i}].enrichmentHints is not a list of hints`);
    }
  });
  (body.issues ?? []).forEach((issue, i) => {
    if (!isText(issue.code)) out.push(`issues[${i}].code is not text`);
    if (!SEVERITIES.has(String(issue.severity))) out.push(`issues[${i}].severity is ${String(issue.severity)}`);
    if (issue.ref !== undefined && !refs.has(issue.ref)) out.push(`issues[${i}].ref ${issue.ref} names no scope entity`);
    if (issue.id !== undefined && !isText(issue.id)) out.push(`issues[${i}].id is not text of 1 to 256 characters`);
    if (typeof issue.message !== "string" || codePoints(issue.message) > 512) out.push(`issues[${i}].message is not text of at most 512 characters`);
  });
  const grounded = body.status === "ok" || body.status === "partial";
  if (grounded !== (body.kpVersion !== undefined)) out.push(`kpVersion is ${body.kpVersion === undefined ? "missing" : "present"} on ${String(body.status)}`);
  if (grounded !== (body.knowledge !== undefined)) out.push(`knowledge is ${body.knowledge === undefined ? "missing" : "present"} on ${String(body.status)}`);
  if (body.kpVersion !== undefined) out.push(...kpVersionProblems(body.kpVersion));
  if (body.knowledge !== undefined) {
    out.push(...profileProblems(body.knowledge.profile));
    if (Array.isArray(body.knowledge.resources)) out.push(...nodeProblems(body));
  }
  const codes = (body.issues ?? []).map((issue) => String(issue.code));
  // the platform harness's cross-rules RESP_TRUNCATED_NOT_PARTIAL and RESP_STATUS_SEVERITY
  if (codes.includes("truncated") && body.completeness !== "partial") out.push("a truncated issue requires completeness partial");
  const degraded = body.completeness === "partial" || codes.some((code) => DEGRADING.has(code));
  if (degraded && SEVERITY_ORDER.indexOf(String(body.status)) > SEVERITY_ORDER.indexOf("partial")) {
    out.push("a partial or degraded answer is at least as severe as partial");
  }
  if (body.status === "ok") {
    if (body.completeness !== "complete") out.push("an ok answer is complete");
    // an ok answer has an `entities` member, empty when the request has no scope entities (contract section 4)
    if (!Array.isArray(body.entities)) out.push("an ok answer has an entities array, empty with no scope entities");
    if (!(body.entities ?? []).every((e) => e.resolution === "resolved")) out.push("an ok answer resolves every entity");
    // the schema's resolveOk: the knowledge of an ok answer holds `resources`
    if (!Array.isArray(body.knowledge?.resources)) out.push("an ok answer's knowledge has a resources array");
  }
  return out;
}

/** One answer that breaks the response schema in one place, and how the platform harness reports it. */
export interface BrokenAnswer {
  name: string;
  body: ResolveResponseBody;
  /** What the in-process check's problem names (a substring of it). */
  names: string;
  /** The harness's RESP_SCHEMA violation: the JSON path and the schema keyword. */
  path: string;
  keyword: string;
}

/** The JSON path of the first resource node with `metrics.current`, in the harness's report form (`/knowledge/resources/0/...`). */
function firstReadingPath(nodes: readonly ResourceNode[], base: string): string | undefined {
  for (const [i, node] of nodes.entries()) {
    const at = `${base}/${i}`;
    if (node.metrics?.current !== undefined) return `${at}/metrics/current/observedAt`;
    const inner = firstReadingPath(node.contains ?? [], `${at}/contains`);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/**
 * Answers that each break the response schema in one place, made from a good `ok` answer that has an entity result
 * and a resource reading. The in-process check must name every one; the platform harness must reject every one, with
 * RESP_SCHEMA at the path and keyword given (the opt-in harness test in context-failure-injection.test.ts).
 */
export function brokenAnswers(good: ResolveResponseBody): BrokenAnswer[] {
  const reading = firstReadingPath(good.knowledge?.resources ?? [], "/knowledge/resources");
  assert.ok(reading !== undefined, "the good answer has a resource with a current reading");
  const kp = "/kpVersion";
  // each change edits a copy of the good answer in place, so the body is read as loose JSON
  const made: Array<[string, (body: Record<string, any>) => void, string, string, string]> = [
    ["generatedAt is not a date", (b) => void (b.kpVersion.generatedAt = "not-a-date"), "kpVersion.generatedAt", `${kp}/generatedAt`, "format"],
    ["generatedAt is a day that is not on the calendar", (b) => void (b.kpVersion.generatedAt = "2026-02-30T00:00:00Z"), "kpVersion.generatedAt", `${kp}/generatedAt`, "format"],
    ["generatedAt has no offset", (b) => void (b.kpVersion.generatedAt = "2026-12-05T10:00:00"), "kpVersion.generatedAt", `${kp}/generatedAt`, "format"],
    ["generatedAt is a number", (b) => void (b.kpVersion.generatedAt = 20261205), "kpVersion.generatedAt", `${kp}/generatedAt`, "type"],
    ["generatedAt is missing", (b) => void delete b.kpVersion.generatedAt, "kpVersion.generatedAt is missing", `${kp}/generatedAt`, "required"],
    ["validForSeconds is missing", (b) => void delete b.kpVersion.validForSeconds, "kpVersion.validForSeconds is missing", `${kp}/validForSeconds`, "required"],
    ["configId is empty", (b) => void (b.kpVersion.configId = ""), "kpVersion.configId", `${kp}/configId`, "minLength"],
    ["version is over 256 characters", (b) => void (b.kpVersion.version = "v".repeat(257)), "kpVersion.version", `${kp}/version`, "maxLength"],
    ["validForSeconds is negative", (b) => void (b.kpVersion.validForSeconds = -1), "kpVersion.validForSeconds", `${kp}/validForSeconds`, "minimum"],
    ["validForSeconds is not an integer", (b) => void (b.kpVersion.validForSeconds = 1.5), "kpVersion.validForSeconds", `${kp}/validForSeconds`, "type"],
    ["an entity's matchedBy is not alias or id", (b) => void (b.entities[0].matchedBy = "fuzzy"), "entities[0].matchedBy", "/entities/0/matchedBy", "enum"],
    ["an ok answer's knowledge has no resources", (b) => void delete b.knowledge.resources, "knowledge has a resources array", "/knowledge/resources", "required"],
    ["a reading's observedAt is not a date-time", (b) => void setAt(b, reading, "yesterday"), "observedAt", reading, "format"],
  ];
  return made.map(([name, change, names, path, keyword]) => {
    const body = JSON.parse(JSON.stringify(good)) as Record<string, any>;
    change(body);
    return { name, body: body as ResolveResponseBody, names, path, keyword };
  });
}

/**
 * A value for a `date-time` member and the platform harness's verdict on it (`true`: the harness takes it). The unit test of
 * isHarnessDateTime reads this table, and so does the opt-in test that sends each value through the harness itself and
 * compares the verdicts, which keeps the table, the function and the harness from drifting apart. A value that is not text
 * is refused by the schema's `type: string`. Every value is JSON, so each can be written into an answer.
 */
export const DATE_TIME_SAMPLES: ReadonlyArray<readonly [value: unknown, harnessTakes: boolean]> = [
  // the usual forms, an offset in any of its three spellings, and a leap day
  ["2026-12-05T10:00:00Z", true],
  ["2026-12-05T10:00:00.123Z", true],
  ["2026-12-05T10:00:00.123456789012345678Z", true],
  ["2026-12-05T10:00:00+10:00", true],
  ["2026-12-05T10:00:00-09:30", true],
  ["2026-12-05T10:00:00-00:00", true],
  ["2026-12-05T10:00:00+23:59", true],
  ["2026-12-05T10:00:00+10", true],
  ["2026-12-05T10:00:00+1000", true],
  ["2028-02-29T00:00:00Z", true],
  ["2000-02-29T00:00:00Z", true],
  ["0000-02-29T00:00:00Z", true],
  // the separator and the letter case: a lower-case t or z, and any white space in place of the T
  ["2026-12-05t10:00:00z", true],
  ["2026-12-05 10:00:00Z", true],
  ["2024-01-01 00:00:00Z", true],
  ["2026-12-05\u00a010:00:00Z", true],
  ["2026-12-05\n10:00:00Z", true],
  ["2026-12-05\t10:00:00Z", true],
  // leap seconds: 23:59:60 in UTC, in any offset that puts it there
  ["2016-12-31T23:59:60Z", true],
  ["2016-12-31T23:59:60.5Z", true],
  ["2016-12-31T18:59:60-05:00", true],
  ["2017-01-01T09:59:60+10:00", true],
  ["2016-12-31T10:59:60+11:00", true],
  ["2016-12-31T23:59:61Z", false],
  ["2026-12-05T10:00:60Z", false],
  ["2026-12-05T23:58:60Z", false],
  ["2026-12-05T10:00:60+10:00", false],
  ["2026-12-05T10:00:62Z", false],
  // a fraction long enough to round up to 60 seconds is a leap second, taken only at 23:59 UTC
  ["2026-12-05T12:34:59.9999999999999Z", true],
  ["2026-12-05T12:34:59.999999999999999999Z", false],
  ["2026-12-05T23:59:59.999999999999999999Z", true],
  ["2026-12-05T10:00:00.Z", false],
  // an offset out of range or in no known spelling
  ["2026-12-05T10:00:00+24:00", false],
  ["2026-12-05T10:00:00+23:60", false],
  ["2026-12-05T10:00:00+10:0", false],
  ["2026-12-05T10:00:00 +10:00", false],
  ["2026-12-05T10:00:00", false],
  // a day that is not on the calendar, a month, hour or minute out of range
  ["2026-02-30T00:00:00Z", false],
  ["2026-02-29T00:00:00Z", false],
  ["1900-02-29T00:00:00Z", false],
  ["2026-04-31T00:00:00Z", false],
  ["2026-13-01T00:00:00Z", false],
  ["2026-00-10T00:00:00Z", false],
  ["2026-12-00T00:00:00Z", false],
  ["2026-12-32T00:00:00Z", false],
  ["2026-12-05T24:00:00Z", false],
  ["2026-12-05T10:60:00Z", false],
  // the wrong shape
  ["2026-12-05", false],
  ["10:00:00Z", false],
  ["2026-12-05T", false],
  ["2026-12-05T10:00Z", false],
  ["2026-12-5T10:00:00Z", false],
  ["26-12-05T10:00:00Z", false],
  ["+002026-12-05T10:00:00Z", false],
  ["\uff12\uff10\uff12\uff16-12-05T10:00:00Z", false],
  ["2026-12-05TT10:00:00Z", false],
  ["2026-12-05T10:00:00Z ", false],
  [" 2026-12-05T10:00:00Z", false],
  ["2026-12-05T10:00:00Z\n", false],
  ["2026-12-05T10:00:00Zz", false],
  ["not-a-date", false],
  ["yesterday", false],
  ["", false],
  [" ", false],
  // not text at all
  [20261205, false],
  [null, false],
  [true, false],
  [{}, false],
  [[], false],
  [["2026-12-05T10:00:00Z"], false],
];

/**
 * A copy of a good answer with this value as `kpVersion.generatedAt`, or as the `observedAt` of its first resource
 * reading; with the JSON path the platform harness reports it at.
 */
export function withDateTime(good: ResolveResponseBody, member: "generatedAt" | "observedAt", value: unknown): { body: ResolveResponseBody; path: string } {
  const body = JSON.parse(JSON.stringify(good)) as Record<string, any>;
  if (member === "generatedAt") {
    body.kpVersion.generatedAt = value;
    return { body: body as ResolveResponseBody, path: "/kpVersion/generatedAt" };
  }
  const path = firstReadingPath(good.knowledge?.resources ?? [], "/knowledge/resources");
  assert.ok(path !== undefined, "the good answer has a resource with a current reading");
  setAt(body, path, value);
  return { body: body as ResolveResponseBody, path };
}

/** Sets the value at a JSON path such as `/knowledge/resources/0/metrics/current/observedAt`. */
function setAt(root: Record<string, any>, path: string, value: unknown): void {
  const keys = path.split("/").slice(1);
  const last = keys.pop();
  let at: Record<string, any> = root;
  for (const key of keys) at = at[key];
  at[last as string] = value;
}

/**
 * Every answer of the context path: HTTP 200, the schema's rules, a whole tree when there is knowledge, X-Cache HIT or
 * MISS on exactly the answers that carry knowledge, and, unless the answer is `unavailable` (which keeps today's shape
 * with no entity results), one result per scope entity in request order (none when the request has no scope entities)
 * with one hint in unresolved[] for each needs-enrichment result and none for anything else.
 */
export function assertAnswer(answer: Asked): void {
  const { body, request, reply } = answer;
  assert.equal(reply.status, 200, `HTTP 200 expected: ${reply.text.slice(0, 200)}`);
  assert.deepEqual(schemaProblems(body, request), [], `the answer breaks the response schema: ${reply.text.slice(0, 400)}`);
  const grounded = body.status === "ok" || body.status === "partial";
  if (grounded) {
    assert.deepEqual(treeProblems(body), [], "the tree is whole");
    assert.deepEqual(undeclaredVocabulary(body), [], "the profile declares every type, role and relationship");
    assert.ok(["HIT", "MISS"].includes(String(xCacheOf(answer))), `X-Cache is HIT or MISS on an answer with knowledge, not ${String(xCacheOf(answer))}`);
  } else {
    assert.equal(xCacheOf(answer), undefined, "no X-Cache header on an answer that carries no knowledge");
  }
  if (body.status === "unavailable") {
    assert.equal(Object.hasOwn(body, "entities"), false, "an unavailable answer has no entity results");
    return;
  }
  assert.deepEqual(
    (body.entities ?? []).map((e) => e.ref),
    scopeRefs(request),
    "one result per scope entity, in request order, and none for a pair that no scope entity names",
  );
  const unresolved = body.unresolved ?? [];
  for (const item of unresolved) {
    assert.deepEqual(Object.keys(item).sort(), ["enrichmentHints", "ref"], "an unresolved item holds a ref and its hints, nothing else");
    assert.equal(item.enrichmentHints?.length, 1, `one hint for ${String(item.ref)}`);
  }
  assert.deepEqual(
    unresolved.map((item) => item.ref).sort(),
    (body.entities ?? []).filter((e) => e.resolution === "needs-enrichment").map((e) => e.ref).sort(),
    "one hint for each needs-enrichment result, and none for a pair or a context pair with no ref",
  );
}

/** An answer that carries no knowledge: no knowledge, kpVersion or completeness, no pair warning, and no X-Cache. */
export function assertKnowledgeFree({ body, reply }: Pick<Asked, "body" | "reply">): void {
  assert.equal(Object.hasOwn(body, "knowledge"), false, "no knowledge on a status that is not ok or partial");
  assert.equal(Object.hasOwn(body, "kpVersion"), false, "no kpVersion on a status that is not ok or partial");
  assert.equal(Object.hasOwn(body, "completeness"), false, "no completeness on a status that is not ok or partial");
  assert.deepEqual(
    (body.issues ?? []).filter((issue) => ["truncated", "unplaced-links", "id-too-long", "unsupported-knowledge"].includes(String(issue.code))),
    [],
    "the pair's own degrading issues are dropped: no knowledge is sent, so nothing is truncated",
  );
  assert.equal(reply.headers["x-cache"], undefined, "no X-Cache header on an answer that carries no knowledge");
}

/** The issues as sorted `code|ref|id` strings (`-` for an absent member): which issues, and for what, without their order. */
export const issueKeys = (body: ResolveResponseBody): string[] =>
  (body.issues ?? []).map((issue) => `${String(issue.code)}|${issue.ref ?? "-"}|${issue.id ?? "-"}`).sort();

export const issuesWith = (body: ResolveResponseBody, code: string): NonNullable<ResolveResponseBody["issues"]> =>
  (body.issues ?? []).filter((issue) => issue.code === code);

/** The entity result of the scope entity with this ref. */
export function resultFor(body: ResolveResponseBody, ref: string): NonNullable<ResolveResponseBody["entities"]>[number] {
  const found = (body.entities ?? []).find((entity) => entity.ref === ref);
  assert.ok(found, `no entity result for ${ref}; entities: ${JSON.stringify(body.entities)}`);
  return found;
}

/** The members of a resolved pair result, in the order given. */
export const resolvedMembers = (boxes: readonly string[]) => boxes.map((id) => ({ id, resolution: "resolved" }));

/** The result of a scope entity that names a grounded pair, with its members in this order. */
export const resolvedResult = (ref: string, boxes: readonly string[]) => ({
  ref,
  resolution: "resolved",
  matchedBy: "id",
  members: resolvedMembers(boxes),
});

/** The old boxes of an answer's tree, in tree order. */
export const sourceOrder = (body: ResolveResponseBody): string[] =>
  (body.knowledge?.resources ?? []).filter((node) => node.roles?.includes("migration-source")).map((node) => node.resourceId);

// ---------------------------------------------------------------------------------------------------------------
// Contexts of a given size
// ---------------------------------------------------------------------------------------------------------------

/** What fills a context's padding, and how many UTF-8 bytes each character takes. */
export const FILLERS = {
  ascii: { char: "x", bytes: 1 },
  "two-byte": { char: "é", bytes: 2 },
  "three-byte": { char: "€", bytes: 3 },
  "four-byte": { char: "\u{1F600}", bytes: 4 },
} as const;
export type Filler = keyof typeof FILLERS;

/**
 * A context that names `pair` (as `pair-1`) and holds one ignored member, `padding`, so that its compact UTF-8 JSON is exactly
 * `bytes` long, made mostly of `filler` characters (and a few ASCII ones to land on the exact count).
 */
export function contextOfBytes(bytes: number, filler: Filler, pair: Pair = SPE): { context: Record<string, unknown>; padding: string } {
  const bare = { ...namedPairContext("pair-1", pair), padding: "" };
  const room = bytes - Buffer.byteLength(JSON.stringify(bare));
  assert.ok(room >= 0, "the target is larger than the context without padding");
  const { char, bytes: width } = FILLERS[filler];
  const count = Math.floor(room / width);
  const padding = char.repeat(count) + "x".repeat(room - count * width);
  const context = { ...namedPairContext("pair-1", pair), padding };
  assert.equal(Buffer.byteLength(JSON.stringify(context)), bytes, "the context is exactly the target size as compact UTF-8 JSON");
  return { context, padding };
}

// ---------------------------------------------------------------------------------------------------------------
// The documented differences between the scope answer and the context answer for one pair
// ---------------------------------------------------------------------------------------------------------------

/**
 * What the context path answers for a pair named by no scope entity, given the scope answer for the same pair: the
 * same body with this request's identity, no entity results (an `unavailable` answer has none either way), no hint in
 * unresolved[] (a pair with no ref has none), and no `ref` on an issue (PRD, The context path).
 */
export function withoutScope(scopeBody: ResolveResponseBody, request: ContextRequestBody): ResolveResponseBody {
  const out = JSON.parse(JSON.stringify(scopeBody)) as ResolveResponseBody;
  Object.assign(out, echoOf(request));
  if (out.status !== "unavailable") out.entities = [];
  delete out.unresolved;
  if (out.issues) out.issues = out.issues.map(({ ref: _ref, ...issue }) => issue);
  return out;
}

/** Every string value in a JSON value, nested ones included; member names are not values. */
export function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(stringValues);
  return [];
}

/** The item at an index that must exist. */
export function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  assert.ok(item !== undefined, `no item at index ${index} of ${list.length}`);
  return item;
}
