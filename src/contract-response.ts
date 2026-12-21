// ResolveResponse bodies of the Intelligence Adapter Contract v1 (sections 4 and 5): the request identity echoed,
// then the outcome and the knowledge. Every outcome, ok or not, is HTTP 200 with its status in the body.
//
// Entity results are for scope entities only, one each in request order: a request with no scope entity has
// `entities: []`. An issue about the pair carries the ref of the first scope entity that names it, and none when only
// the context names the pair; an issue with no ref has no hint in `unresolved[]`.
import {
  type AdmittedPair,
  type ContextRefusal,
  type Identity,
  type Pair,
  type RefusedEntity,
  type ResolveRequest,
  SUPPORTED_KNOWLEDGE,
} from "./contract-request.ts";
import { ID_MAX, type ResourceNode, type TooLongId, type UnplacedLinks } from "./contract-tree.ts";
import type { GroundingProblem } from "./errors.ts";

/** The KP Master Config this adapter answers from; its version is the date of Episteme's data. */
export const CONFIG_ID = "vlm-box-migration-kp-v1";

/** The full knowledge of one pair, before any request's candidate limit or size cap: what the result cache holds. */
export interface PairKnowledge {
  dataDate: string;
  /** The id of the graph load every fact came from; a fresh-required probe compares against it. */
  graphId: string;
  generatedAt: string;
  resources: ResourceNode[];
  /** Services with links the tree could not place. */
  unplaced: UnplacedLinks[];
  /** Services, ports and planned boxes left out because their ids would be over ID_MAX characters. */
  tooLong: TooLongId[];
}

/** What bounds a grounded answer besides the request's own limits. */
export interface AnswerLimits {
  /** kpVersion.validForSeconds: the result-cache TTL. */
  validForSeconds: number;
  /** The decoded size cap of the answer, in bytes; a body exactly at the cap is allowed. */
  maxResponseBytes: number;
}

/**
 * Why an answer is `unavailable`. `failed` is an Episteme outage the client's retries confirmed and `resolving` a
 * budget that ran out while the build carries on; every other reason is a `kp-unavailable` (contract section 5).
 */
export type UnavailableReason = "failed" | "resolving" | "timeout" | "error" | "busy" | "graph";

interface Issue {
  code: string;
  severity: "info" | "warning" | "error";
  ref?: string;
  id?: string;
  message: string;
}

type Resolution = "resolved" | "not-found" | "needs-enrichment";

type Status = "ok" | "partial" | "not-found" | "needs-enrichment" | "unavailable";

/** The result of one request entity. An entity that was not looked up has no members. */
interface EntityResult {
  ref: string;
  resolution: Resolution;
  matchedBy?: "id";
  members?: Array<{ id: string; resolution: Resolution }>;
}

export interface ResolveResponse extends Identity {
  status: Status;
  completeness?: "complete" | "partial";
  kpVersion?: { configId: string; version: string; generatedAt: string; validForSeconds: number };
  entities?: EntityResult[];
  unresolved?: Array<{ ref: string; enrichmentHints: string[] }>;
  issues?: Issue[];
  knowledge?: { profile: typeof PROFILE; resources: ResourceNode[] };
}

/** The domain vocabulary, declared once (contract section 4). supportedBy and carriedOn are containment links. */
const PROFILE = {
  resourceTypes: {
    device: "A network box: an old box to migrate, a planned box that can replace one, or a device on a service's path.",
    port:
      "A physical interface, nested in its device and named <device>/<interface>. metrics.current: operationallyUp and " +
      "administrativelyUp (1 or 0) from the daily interface snapshot, and serviceCount, the services of this answer it carries.",
    service:
      "A customer service of an old box, written once and linked to the old boxes that support it and the ports that carry " +
      "it. metrics.current counts those ports as links: linksUp, linksFault (down while administratively up), linksOff " +
      "(administratively shut down) and linksTotal. attributes.linkStatus rolls them up: WORKING, DEGRADED, DOWN, OFF, or " +
      "UNKNOWN when no link data exists. An SPE's links are every port on the service's path; an ASR 9010's are its own ports.",
  },
  roles: {
    "migration-source": "An old box of the pair to migrate.",
    "migration-target":
      "A planned box at the same site that can replace an old box; metrics.current.serviceCount is the services it already carries.",
    "service-path": "A device on the path of an SPE's service, holding the ports that carry it.",
  },
  relationshipTypes: {
    supportedBy: { meaning: "containment", description: "The service is supported by this old box." },
    carriedOn: { meaning: "containment", description: "The service rides on this port." },
  },
} as const;

/**
 * The bounds of an issue, so the issue list cannot outgrow the size cap on its own: an `id` is at most ID_MAX
 * characters (the request's own limit on an id) and a `message` at most MESSAGE_MAX. With at most one
 * unsupported-knowledge, UNPLACED_ISSUES_MAX + 1 unplaced-links, TOO_LONG_ISSUES_MAX + 1 id-too-long and one truncated
 * warning, an `ok` or `partial` answer holds at most 44 issues. An entity answer without knowledge holds one issue per
 * entity that is not resolved; unavailable answers hold one envelope issue.
 */
const MESSAGE_MAX = 512;
/** An upstream name quoted in a message is cut to this many characters, so the message keeps its sense. */
const QUOTED_NAME_MAX = 200;
/** One unplaced-links issue per service up to this many; the rest are summed up in one more issue. */
const UNPLACED_ISSUES_MAX = 20;
/** One id-too-long issue per left-out id up to this many; the rest are summed up in one more issue. */
const TOO_LONG_ISSUES_MAX = 20;
/** An id-too-long issue quotes only this many characters of the id. */
const TOO_LONG_QUOTED = 40;

/** The text, cut to `max` characters with "..." at the end when it is longer; a surrogate pair is never split. */
function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 3;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}...`;
}
const clip = (message: string) => clipText(message, MESSAGE_MAX);

/** The `ref` member of an issue about the pair: the first scope entity that names it, or none. */
const refOf = (ref: string | undefined): { ref?: string } => (ref === undefined ? {} : { ref });

function echo(identity: Identity): Identity {
  const spec = identity.intentSpecification;
  return {
    requestId: identity.requestId,
    correlationId: identity.correlationId,
    specKey: identity.specKey,
    intentSpecification: { id: spec.id, version: spec.version, major: spec.major },
    intentId: identity.intentId,
    intentVersion: identity.intentVersion,
  };
}

/**
 * The grounded answer: `ok` and complete, or `partial` when a kind is unsupported, links could not be placed, or the
 * candidate limit or the size cap cut nodes. Both cuts keep whole top-level nodes in answer order, so a kept service's
 * containment links always name kept nodes. When even the smallest grounded answer (no resources, its issues and the
 * truncated warning) is over the size cap, the answer is the fixed `response-too-large` one instead.
 */
export function answer(request: ResolveRequest, pair: Pair, knowledge: PairKnowledge, limits: AnswerLimits): ResolveResponse {
  const issues: Issue[] = [];
  const unsupported = request.knowledgeRequired.filter((kind) => !SUPPORTED_KNOWLEDGE.has(kind));
  if (unsupported.length > 0) {
    issues.push({
      code: "unsupported-knowledge",
      severity: "warning",
      ...refOf(pair.ref),
      message: clip(`This adapter does not provide ${unsupported.join(", ")}.`),
    });
  }
  issues.push(...unplacedIssues(pair.ref, knowledge.unplaced));
  issues.push(...tooLongIssues(pair.ref, knowledge.tooLong));

  const resources = knowledge.resources;
  const sizes = resources.map(size);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  const byCandidates = withinLimit(sizes, request.maxCandidates);
  const causes = (sizeCapped: boolean) => [
    ...(byCandidates < resources.length ? [`limits.maxCandidates is ${request.maxCandidates}`] : []),
    ...(sizeCapped ? [`the answer may hold at most ${limits.maxResponseBytes} bytes`] : []),
  ];
  const reply = (cut: number, sizeCapped: boolean): ResolveResponse => {
    const count = sizes.slice(0, cut).reduce((sum, n) => sum + n, 0);
    const all = cut < resources.length ? [...issues, truncated(count, total, causes(sizeCapped))] : issues;
    return grounded(request, knowledge, limits.validForSeconds, all, resources.slice(0, cut));
  };

  const first = reply(byCandidates, false);
  if (bytesOf(first) <= limits.maxResponseBytes) return first;
  const cut = reply(withinBytes(byCandidates, resources, (n) => reply(n, true), limits.maxResponseBytes), true);
  return withinCap(request, cut, limits.maxResponseBytes);
}

/**
 * The grounded body. It is sent only when no scope entity was refused, so every scope entity names the pair and gets the
 * pair's result, with its members in its own request order; with no scope entity, `entities` is empty.
 */
function grounded(
  request: ResolveRequest,
  knowledge: PairKnowledge,
  validForSeconds: number,
  issues: Issue[],
  resources: ResourceNode[],
): ResolveResponse {
  const complete = issues.length === 0;
  return {
    ...echo(request.identity),
    status: complete ? "ok" : "partial",
    completeness: complete ? "complete" : "partial",
    kpVersion: { configId: CONFIG_ID, version: knowledge.dataDate, generatedAt: knowledge.generatedAt, validForSeconds },
    entities: request.entities.flatMap((entity) => (entity.admitted ? [resolvedPair(entity)] : [])),
    ...(issues.length > 0 ? { issues } : {}),
    knowledge: { profile: PROFILE, resources },
  };
}

function resolvedPair(pair: AdmittedPair): EntityResult {
  return {
    ref: pair.ref,
    resolution: "resolved",
    matchedBy: "id",
    members: pair.boxes.map((id) => ({ id, resolution: "resolved" as const })),
  };
}

/** The `truncated` warning: how many nodes are kept, and which limits cut the rest. */
function truncated(count: number, total: number, causes: readonly string[]): Issue {
  return {
    code: "truncated",
    severity: "warning",
    message:
      `The answer holds ${count} of ${total} nodes because ${causes.join(" and ")}; whole top-level nodes are kept ` +
      "in order: old boxes, path devices, services, planned boxes.",
  };
}

/**
 * One warning per service whose links could not all be placed, the first UNPLACED_ISSUES_MAX by name, then a sum. A
 * service is the warning's `id` when its name is within ID_MAX characters; a longer name is only quoted, cut short, in
 * the message, since a cut id would name no resource.
 */
function unplacedIssues(ref: string | undefined, unplaced: readonly UnplacedLinks[]): Issue[] {
  const named = unplaced.slice(0, UNPLACED_ISSUES_MAX).map(
    ({ service, links }): Issue => ({
      code: "unplaced-links",
      severity: "warning",
      ...refOf(ref),
      ...(service.length <= ID_MAX ? { id: service } : {}),
      message: clip(
        `${links} ${links === 1 ? "link" : "links"} of service ${clipText(service, QUOTED_NAME_MAX)} ` +
          `${links === 1 ? "has" : "have"} no device or interface name, so the answer leaves ${links === 1 ? "it" : "them"} ` +
          "out of its ports and link counts.",
      ),
    }),
  );
  const rest = unplaced.slice(UNPLACED_ISSUES_MAX);
  if (rest.length === 0) return named;
  const links = rest.reduce((sum, item) => sum + item.links, 0);
  return [
    ...named,
    {
      code: "unplaced-links",
      severity: "warning",
      ...refOf(ref),
      message: `${rest.length} more services have ${links} links with no device or interface name, left out the same way.`,
    },
  ];
}

const TOO_LONG_WHAT: Record<TooLongId["kind"], { what: string; leftOut: string }> = {
  service: { what: "A service named", leftOut: "it with its links" },
  port: { what: "A port with the id", leftOut: "it with the links of the services it carries" },
  device: { what: "A planned box named", leftOut: "it" },
};

/**
 * One warning per left-out id, the first TOO_LONG_ISSUES_MAX in id order, then a sum. A warning has no `id`, since an
 * id over ID_MAX characters cannot be one: its message quotes only the first TOO_LONG_QUOTED characters.
 */
function tooLongIssues(ref: string | undefined, tooLong: readonly TooLongId[]): Issue[] {
  const named = tooLong.slice(0, TOO_LONG_ISSUES_MAX).map(({ kind, id }): Issue => {
    const { what, leftOut } = TOO_LONG_WHAT[kind];
    return {
      code: "id-too-long",
      severity: "warning",
      ...refOf(ref),
      message: clip(
        `${what} "${startOf(id, TOO_LONG_QUOTED)}..." has ${id.length} characters, over the ${ID_MAX} ` +
          `allowed for an id, so the answer leaves out ${leftOut}.`,
      ),
    };
  });
  const rest = tooLong.length - named.length;
  if (rest <= 0) return named;
  return [
    ...named,
    {
      code: "id-too-long",
      severity: "warning",
      ...refOf(ref),
      message: `${rest} more ${rest === 1 ? "id is" : "ids are"} over ${ID_MAX} characters and left out the same way.`,
    },
  ];
}

/** The first `max` characters of the text; a surrogate pair is never split. */
function startOf(text: string, max: number): string {
  let end = Math.min(max, text.length);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/**
 * One part of an answer without knowledge: a scope entity's result, its hint when it needs enrichment, and its issue;
 * or, for a pair or a refusal that no scope entity owns, only its status and an issue with no ref.
 */
interface Part {
  status: Status;
  entity?: EntityResult;
  hint?: string;
  issue?: Issue;
}

/** The statuses this adapter answers, most severe first: the contract's order (section 5), less the ones it never gives. */
const SEVERITY: readonly Status[] = ["unavailable", "not-found", "needs-enrichment", "partial", "ok"];

/**
 * The answer that carries no knowledge, for a request with an entity or a context pair that is not grounded, or whose
 * pair could not be grounded: one result for every scope entity in request order, with a hint in `unresolved[]` for
 * each that needs enrichment and an issue saying why for each that is not resolved. A refused context pair, and a
 * grounding problem of a pair that no scope entity names, give an issue with no ref and no result. The status is the
 * most severe outcome of them all. A pair that did ground is `resolved` but sends none of its knowledge or its own
 * issues, since the answer is neither `ok` nor `partial`. `problem` is why the pair could not be grounded; without it
 * the pair, if the request has one, grounded.
 */
export function entitiesAnswer(request: ResolveRequest, problem?: GroundingProblem): ResolveResponse {
  const { pair } = request;
  const parts: Part[] = [
    // every admitted scope entity names the pair; its issue goes once, with the first of them
    ...request.entities.map((entity) => (entity.admitted ? pairPart(entity, problem, entity.ref === pair?.ref) : refusedPart(entity))),
    ...(problem !== undefined && pair !== undefined && pair.ref === undefined
      ? [{ status: problem.outcome, issue: problemIssue(problem, undefined) }]
      : []),
    ...request.contextRefusals.map(contextPart),
  ];
  const unresolved = parts.flatMap(({ entity, hint }) =>
    entity === undefined || hint === undefined ? [] : [{ ref: entity.ref, enrichmentHints: [hint] }],
  );
  return {
    ...echo(request.identity),
    status: SEVERITY.find((status) => parts.some((part) => part.status === status)) ?? "ok",
    entities: parts.flatMap(({ entity }) => (entity === undefined ? [] : [entity])),
    ...(unresolved.length > 0 ? { unresolved } : {}),
    issues: parts.flatMap(({ issue }) => (issue === undefined ? [] : [issue])),
  };
}

/**
 * A scope entity's part for the pair it names: `resolved`, or `not-found` or `needs-enrichment` with the members
 * concerned, in the entity's own order, and with the issue when `withIssue`.
 */
function pairPart(entity: AdmittedPair, problem: GroundingProblem | undefined, withIssue: boolean): Part {
  if (problem === undefined) return { status: "ok", entity: resolvedPair(entity) };
  const concerned = new Set(problem.ids);
  return {
    status: problem.outcome,
    entity: {
      ref: entity.ref,
      resolution: problem.outcome,
      members: entity.boxes.map((id) => ({ id, resolution: concerned.has(id) ? problem.outcome : ("resolved" as const) })),
    },
    ...(problem.outcome === "needs-enrichment" ? { hint: problem.hint } : {}),
    ...(withIssue ? { issue: problemIssue(problem, entity.ref) } : {}),
  };
}

/** The issue of a grounding problem, about the box concerned when it is one box. */
function problemIssue(problem: GroundingProblem, ref: string | undefined): Issue {
  const [only] = problem.ids;
  return {
    code: problem.code,
    severity: "error",
    ...refOf(ref),
    ...(problem.ids.length === 1 && only !== undefined ? { id: only } : {}),
    message: clip(problem.message),
  };
}

/** A refusal of the context: `needs-enrichment`, since nothing was looked up, with no result, no hint and no ref. */
function contextPart({ code, message }: ContextRefusal): Part {
  return { status: "needs-enrichment", issue: { code, severity: "error", message } };
}

/** An entity that was not looked up: `needs-enrichment`, with no members, since none was asked for. */
function refusedPart({ ref, code, message, hint }: RefusedEntity): Part {
  return {
    status: "needs-enrichment",
    entity: { ref, resolution: "needs-enrichment" },
    hint,
    issue: { code, severity: "error", ref, message },
  };
}

/**
 * The one issue of an answer that cannot fit the size cap even with every resource left out. Its text is fixed and
 * quotes nothing from Episteme, so its size never depends on the data.
 */
const TOO_LARGE: Issue = {
  code: "response-too-large",
  severity: "error",
  message: "The answer would exceed the adapter's response size cap even with every resource left out.",
};

/**
 * The answer as it is when it is within `maxBytes` decoded; otherwise `unavailable` with the fixed response-too-large
 * issue. That fixed answer is the smallest the adapter sends: the echoed identity, whose fields the request bounds,
 * and one short issue. It is under 10 KiB even with every identity field at the request's limit, so it fits the
 * 16 KiB floor of MAX_RESPONSE_BYTES; only a smaller cap passed to createServer directly could be below it.
 */
export function withinCap(request: ResolveRequest, body: ResolveResponse, maxBytes: number): ResolveResponse {
  if (bytesOf(body) <= maxBytes) return body;
  return { ...echo(request.identity), status: "unavailable", issues: [{ ...TOO_LARGE }] };
}

/**
 * The one issue of each reason, its code and its fixed text. II MS opens its breaker for every pair of the adapter at
 * once on `kp-failed` and does not count `still-resolving` as a failure, so each code has its one reason; the other
 * reasons share `kp-unavailable`, and their texts say why.
 */
const UNAVAILABLE: Record<UnavailableReason, { code: "kp-failed" | "still-resolving" | "kp-unavailable"; message: string }> = {
  failed: { code: "kp-failed", message: "The knowledge plane is unavailable: its calls still failed after the adapter's retries." },
  resolving: { code: "still-resolving", message: "The answer is still being built; try again in a few seconds." },
  timeout: { code: "kp-unavailable", message: "The knowledge plane did not answer within the time budget." },
  error: { code: "kp-unavailable", message: "The knowledge plane could not be reached or did not answer properly." },
  busy: { code: "kp-unavailable", message: "The adapter is already building as many answers as it allows at once; try again shortly." },
  graph: { code: "kp-unavailable", message: "The knowledge plane's data could not be confirmed to come from one dated graph version; try again." },
};

/**
 * `unavailable`, with the one issue of its reason: `kp-failed` when every try of an Episteme call failed with an
 * outage sign, `still-resolving` when the budget ran out while the build carries on, and otherwise `kp-unavailable`:
 * Episteme failed in another way, a probe or a joined build ran out of time, the graph changed during the build, or
 * the adapter is at a limit. The message is fixed text and never carries an upstream payload.
 */
export function unavailableAnswer(request: ResolveRequest, reason: UnavailableReason): ResolveResponse {
  const { code, message } = UNAVAILABLE[reason];
  return { ...echo(request.identity), status: "unavailable", issues: [{ code, severity: "error", message }] };
}

const size = (node: ResourceNode): number => 1 + (node.contains ?? []).reduce((sum, child) => sum + size(child), 0);

/**
 * Contract section 4: limits.maxCandidates counts every node at any depth. Whole top-level nodes are kept in answer
 * order until the next one does not fit; the result is how many.
 */
function withinLimit(sizes: readonly number[], limit: number): number {
  let count = 0;
  let cut = 0;
  for (const n of sizes) {
    if (count + n > limit) break;
    count += n;
    cut++;
  }
  return cut;
}

const bytesOf = (body: unknown): number => Buffer.byteLength(JSON.stringify(body));

/**
 * Contract section 8: II MS counts the answer's bytes after decoding against its size cap. The most top-level nodes,
 * below `over` (a count already known not to fit), whose answer is within `maxBytes`; 0 when none is.
 *
 * The answer with `cut` nodes is the answer with none plus each kept node's JSON and a comma between nodes, so the
 * search serialises each node once and only the small envelope per step. The envelope changes with `cut` only in the
 * truncated warning's counts, so the size grows with `cut` and a binary search finds the largest cut that fits.
 */
function withinBytes(over: number, resources: readonly ResourceNode[], replyWith: (cut: number) => ResolveResponse, maxBytes: number): number {
  const prefix = [0];
  for (let i = 0; i < over; i++) prefix.push((prefix[i] ?? 0) + Buffer.byteLength(JSON.stringify(resources[i])));
  const bytesAt = (cut: number): number => {
    const envelope = replyWith(cut);
    const empty = bytesOf({ ...envelope, knowledge: { ...envelope.knowledge, resources: [] } });
    return empty + (prefix[cut] ?? 0) + Math.max(0, cut - 1);
  };
  let fits = 0;
  let low = 1;
  let high = over - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (bytesAt(mid) <= maxBytes) {
      fits = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  // the arithmetic above is exact for JSON.stringify; the full serialisation confirms it
  while (fits > 0 && bytesOf(replyWith(fits)) > maxBytes) fits--;
  return fits;
}
