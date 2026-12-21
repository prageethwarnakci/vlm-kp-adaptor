// Reads a ResolveRequest of the Intelligence Adapter Contract v1 (sections 3 and 4). The checks mirror the
// contract's resolve-request schema, plus the rules a schema cannot state (the major must equal the version's
// major). Any failure of those is a 400. The contract has one call, so no body names an operation: an `operation`
// member is refused like `contractVersion`.
//
// A request that passes is never a 400. Each of its entities is either the one device pair of two boxes this adapter
// grounds or an entity it does not ground, which is answered with its own result and a domain issue code and never
// reaches Episteme. The reasons are tried in a fixed order and the first that applies is the only one given.
//
// A request that carries the intent's `context` (contract section 4; PRD AD-43) may leave out `scope`, which is read as
// on a request without a context. The context is checked before anything is looked up: its size, then the shape of
// `constraints.boxPairs`, its only member read, which holds exactly one named pair. A context pair whose names are not
// two device names is refused, as a scope entity is. Beside an admitted scope device pair, the context's pair is the
// same pair (the same two names, in either order and in exact case) or another, refused with `entity-limit` and never
// looked up: one pair is grounded per request. After reading, only the pair's two names are kept: nothing refers to the
// context or to the pair's name.
import { badRequest } from "./errors.ts";

/** The knowledge kinds this adapter answers; any other kind asked for makes the answer partial. */
export const SUPPORTED_KNOWLEDGE: ReadonlySet<string> = new Set([
  "candidate-resources",
  "services-on-ports",
  "containment",
  "current-performance",
  "profile",
]);

/** The request identity every response echoes (contract section 3). */
export interface Identity {
  requestId: string;
  correlationId: string;
  specKey: string;
  intentSpecification: { id: string; version: string; major: number };
  intentId: string;
  intentVersion: string;
}

/** The one pair a request grounds. */
export interface Pair {
  /** The ref of the scope entity that names the pair; undefined when only the context names it. */
  ref?: string | undefined;
  /** The two old boxes, in the scope entity's order, else the context's: the lookup, cache and resource order. */
  boxes: [string, string];
}

/** A device-pair entity of the scope that this adapter grounds. */
export interface AdmittedPair extends Pair {
  admitted: true;
  ref: string;
  /** The two old boxes, in this entity's own request order. */
  boxes: [string, string];
}

/** The domain issue codes of an entity that is not grounded, in the order their reasons are tried. */
export type RefusalCode = "unsupported-entity" | "invalid-box-id" | "duplicate-ref" | "entity-limit";

/** Why an entity is not grounded, in fixed words that quote nothing from the request. */
export interface Refusal {
  code: RefusalCode;
  message: string;
  /** What would let the adapter ground the entity: the one hint of its `unresolved[]` item. */
  hint: string;
}

/** An entity of a valid request that this adapter does not ground. */
export interface RefusedEntity extends Refusal {
  admitted: false;
  ref: string;
}

export type ScopeEntity = AdmittedPair | RefusedEntity;

/**
 * A refusal that no scope entity owns, so its issue has no `ref` and it has no hint: the `context`'s pair, not looked
 * up because its names are not two device names or because a scope entity names another pair. Its text is fixed,
 * names the pair by its path and quotes nothing from the request, the pair's name included.
 */
export interface ContextRefusal {
  code: "invalid-box-id" | "entity-limit";
  message: string;
}

export interface ResolveRequest {
  identity: Identity;
  /** Every entity of the scope, in request order; none when the request has no scope. */
  entities: ScopeEntity[];
  /** The one pair to ground: the admitted scope entity's, else the context's. Undefined when neither gives one. */
  pair: Pair | undefined;
  /** The refusal of the `context`'s pair, at most one; none for a request without a context. */
  contextRefusals: ContextRefusal[];
  knowledgeRequired: string[];
  /** `fresh-required`: ask Episteme again rather than answer from the cache. */
  fresh: boolean;
  /** The smallest maximum age over the kinds asked for, in seconds. */
  maxAgeSeconds: number;
  maxCandidates: number;
}

type Json = Record<string, unknown>;

const NAME = /^[a-z][a-z0-9-]*$/;
const VERSION = /^[1-9][0-9]*\.[1-9][0-9]*$/;
const BOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
/** The pattern of a pair's name in `boxPairs`: the expression schema's `propertyNames`, the device-name form. */
const PAIR_NAME = BOX_NAME;
const DEVICE_PAIR = "device-pair";

const REFUSALS = {
  unsupported: {
    code: "unsupported-entity",
    message: "This adapter grounds only a device-pair entity given as two members, so it does not ground this entity.",
    hint: "Give each pair of old boxes as a device-pair entity whose members are the two box names.",
  },
  invalidBox: {
    code: "invalid-box-id",
    message:
      "A device pair needs two different box names, each of 3 to 64 letters, digits, dots, dashes and underscores " +
      "starting with a letter or digit, so this pair is not looked up.",
    hint: "Give the two boxes by their device names, which must differ by more than letter case.",
  },
  duplicateRef: {
    code: "duplicate-ref",
    message: "This entity repeats the ref of an earlier entity, so it is not grounded.",
    hint: "Give every entity of the request its own ref.",
  },
  limit: {
    code: "entity-limit",
    message: "This adapter grounds one device pair per request, and an earlier entity is that pair, so this pair is not grounded.",
    hint: "Send one device pair per request.",
  },
} as const satisfies Record<string, Refusal>;

/** The most bytes a `context` may hold as compact UTF-8 JSON (contract section 4). */
const CONTEXT_MAX_BYTES = 65_536;
const BOX_PAIRS = "context.constraints.boxPairs";

/** The refusal of the context pair whose names are not two device names; its text names the path, not the pair. */
const INVALID_CONTEXT_PAIR: ContextRefusal = {
  code: "invalid-box-id",
  message:
    `The box pair in ${BOX_PAIRS} needs two different box names, each of 3 to 64 letters, digits, dots, dashes and ` +
    "underscores starting with a letter or digit, so it is not looked up.",
};

/** The refusal of the context pair when an admitted scope entity names another pair; it quotes no name. */
const CONTEXT_ENTITY_LIMIT: ContextRefusal = {
  code: "entity-limit",
  message: `This adapter grounds one box pair per request, and a scope entity names another pair, so the pair in ${BOX_PAIRS} is not looked up.`,
};

const invalid = (message: string) => badRequest("INVALID_REQUEST", message);

function object(value: unknown, at: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${at} must be an object.`);
  return value as Json;
}

function list(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw invalid(`${at} must be a non-empty array.`);
  return value;
}

/** The schema's `maxLength` of request text, in Unicode characters (code points), not UTF-16 code units. */
const TEXT_MAX = 256;

/**
 * Text of 1 to TEXT_MAX characters. A character is at most two UTF-16 code units, so a string of over twice TEXT_MAX
 * units is refused without a scan; only a string within that is counted, so a large body text costs nothing to refuse.
 */
function text(value: unknown, at: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 2 * TEXT_MAX || codePointsOver(value, TEXT_MAX)) {
    throw invalid(`${at} must be text of 1 to 256 characters.`);
  }
  return value;
}

/** Whether the text has more than `max` code points; a pair of surrogates counts once, a lone surrogate once. */
function codePointsOver(value: string, max: number): boolean {
  let count = 0;
  for (const _ of value) if (++count > max) return true;
  return false;
}

function name(value: unknown, at: string): string {
  if (typeof value !== "string" || value.length > 64 || !NAME.test(value)) throw invalid(`${at} must be a kebab-case name.`);
  return value;
}

function wholeNumber(value: unknown, at: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw invalid(`${at} must be a whole number of at least ${min}.`);
  }
  return value;
}

export function parseResolveRequest(body: unknown): ResolveRequest {
  const root = object(body, "The body");
  if (Object.hasOwn(root, "contractVersion")) throw invalid("The contract version belongs in the path, never in the body.");
  if (Object.hasOwn(root, "operation")) throw invalid("The contract has one call, so the body names no operation.");

  const identity = identityOf(root);
  name(root.purpose, "purpose");
  // with no context, scope is required and read as before; beside a context it is optional
  const grounding = Object.hasOwn(root, "context")
    ? contextPathOf(Object.hasOwn(root, "scope") ? object(root.scope, "scope") : undefined, root.context)
    : { ...scopeOf(object(root.scope, "scope")), contextRefusals: [] };
  const knowledgeRequired = knowledgeOf(root.knowledgeRequired);
  const freshness = object(root.freshness, "freshness");
  const mode = freshness.mode;
  if (mode !== "cached-ok" && mode !== "fresh-required") throw invalid("freshness.mode must be cached-ok or fresh-required.");
  const maxAgeSeconds = maxAgeOf(object(freshness.maxAgeSeconds, "freshness.maxAgeSeconds"), knowledgeRequired);
  const maxCandidates = wholeNumber(object(root.limits, "limits").maxCandidates, "limits.maxCandidates", 1);

  return { identity, ...grounding, knowledgeRequired, fresh: mode === "fresh-required", maxAgeSeconds, maxCandidates };
}

function identityOf(root: Json): Identity {
  const spec = object(root.intentSpecification, "intentSpecification");
  const version = spec.version;
  if (typeof version !== "string" || version.length > 64 || !VERSION.test(version)) {
    throw invalid("intentSpecification.version must be MAJOR.MINOR, each above 0.");
  }
  const major = wholeNumber(spec.major, "intentSpecification.major", 1);
  if (String(major) !== version.slice(0, version.indexOf("."))) {
    throw invalid("intentSpecification.major must equal the number before the first dot of intentSpecification.version.");
  }
  return {
    requestId: text(root.requestId, "requestId"),
    correlationId: text(root.correlationId, "correlationId"),
    specKey: text(root.specKey, "specKey"),
    intentSpecification: { id: text(spec.id, "intentSpecification.id"), version, major },
    intentId: text(root.intentId, "intentId"),
    intentVersion: text(root.intentVersion, "intentVersion"),
  };
}

/** The entities of the scope in request order, each admitted or refused; a schema failure in any entity throws. */
function scopeOf(scope: Json): { entities: ScopeEntity[]; pair: AdmittedPair | undefined } {
  const entities: ScopeEntity[] = [];
  const refs = new Set<string>();
  let pair: AdmittedPair | undefined;
  for (const [i, item] of list(scope.entities, "scope.entities").entries()) {
    const entity = entityOf(item, `scope.entities[${i}]`);
    const boxes = admit(entity, refs.has(entity.ref), pair !== undefined);
    refs.add(entity.ref);
    if (Array.isArray(boxes)) {
      pair = { admitted: true, ref: entity.ref, boxes };
      entities.push(pair);
    } else {
      entities.push({ admitted: false, ref: entity.ref, ...boxes });
    }
  }
  return { entities, pair };
}

/**
 * The context path: the scope's entities when it has a scope, read as without a context, and the context's one pair.
 * That pair is refused with `invalid-box-id` when its names are not two device names. Otherwise, with no admitted scope
 * entity it is the pair to ground; beside one it is the same pair, grounded in the scope entity's order, or another,
 * refused with `entity-limit` and never looked up. Either refusal leaves the scope's pair to be grounded.
 */
function contextPathOf(
  scope: Json | undefined,
  context: unknown,
): { entities: ScopeEntity[]; pair: Pair | undefined; contextRefusals: ContextRefusal[] } {
  const { entities, pair: inScope } = scope === undefined ? { entities: [], pair: undefined } : scopeOf(scope);
  const [a, b] = contextPairOf(context);
  if (!deviceNames(a, b)) return { entities, pair: inScope, contextRefusals: [INVALID_CONTEXT_PAIR] };
  if (inScope === undefined) return { entities, pair: { boxes: [a, b] }, contextRefusals: [] };
  if (samePair(inScope.boxes, [a, b])) return { entities, pair: inScope, contextRefusals: [] };
  return { entities, pair: inScope, contextRefusals: [CONTEXT_ENTITY_LIMIT] };
}

/** The same two names, in either order and in exact case. */
const samePair = ([a, b]: readonly [string, string], [c, d]: readonly [string, string]): boolean =>
  (a === c && b === d) || (a === d && b === c);

/**
 * The one pair of `context.constraints.boxPairs`, its only member read: an object with exactly one own member, whose
 * name has the device-name form and whose value is two strings. A 400 names the path of what cannot be read and quotes
 * no value and no name: a context over CONTEXT_MAX_BYTES as compact UTF-8 JSON, or one whose `constraints`,
 * `boxPairs`, the pair's name or the pair has another shape. An inherited member is never a pair, and the value of a
 * name that fails the pattern, `__proto__` among them, is never read.
 */
function contextPairOf(value: unknown): [string, string] {
  if (compactJsonOver(value, CONTEXT_MAX_BYTES)) throw invalid(`context must be at most ${CONTEXT_MAX_BYTES} bytes as compact UTF-8 JSON.`);
  const context = object(value, "context");
  const constraints = object(ownMember(context, "constraints"), "context.constraints");
  const pairs = object(ownMember(constraints, "boxPairs"), BOX_PAIRS);
  const [pairName, ...others] = Object.keys(pairs);
  if (pairName === undefined || others.length > 0) throw invalid(`${BOX_PAIRS} must hold exactly one pair.`);
  if (!PAIR_NAME.test(pairName)) {
    throw invalid(`The name of the pair in ${BOX_PAIRS} must be 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.`);
  }
  const pair = pairs[pairName];
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
    throw invalid(`The pair in ${BOX_PAIRS} must be an array of two strings.`);
  }
  return [pair[0], pair[1]];
}

/** A member the object holds itself; one it would only inherit is absent. */
const ownMember = (value: Json, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

/**
 * Whether the value, written as compact JSON the way JSON.stringify writes it, is over `max` bytes of UTF-8. The
 * value is walked without recursion, so a deeply nested context cannot exhaust the stack, and the walk stops once the
 * count is over `max`. Each string, number, boolean and null is measured by JSON.stringify itself.
 */
function compactJsonOver(value: unknown, max: number): boolean {
  let bytes = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0 && bytes <= max) {
    const item = pending.pop();
    if (Array.isArray(item)) {
      // the brackets and a comma between items
      bytes += 2 + Math.max(0, item.length - 1);
      for (const element of item) pending.push(element);
    } else if (typeof item === "object" && item !== null) {
      const keys = Object.keys(item);
      // the braces, a comma between members and a colon in each
      bytes += 2 + Math.max(0, keys.length - 1) + keys.length;
      for (const key of keys) {
        bytes += Buffer.byteLength(JSON.stringify(key));
        pending.push((item as Json)[key]);
      }
    } else {
      bytes += Buffer.byteLength(JSON.stringify(item));
    }
  }
  return bytes > max;
}

/** Two device names that differ by more than letter case: the names of a pair this adapter can look up. */
function deviceNames(a: string, b: string): boolean {
  return BOX_NAME.test(a) && BOX_NAME.test(b) && a.toLowerCase() !== b.toLowerCase();
}

/** An entity as the request schema allows it: exactly one of term, id or members; `members` holds the member ids. */
function entityOf(value: unknown, at: string): { ref: string; kind: string; members: string[] } {
  const entity = object(value, at);
  const ref = text(entity.ref, `${at}.ref`);
  const kind = name(entity.kind, `${at}.kind`);
  name(entity.role, `${at}.role`);
  if (["term", "id", "members"].filter((key) => Object.hasOwn(entity, key)).length !== 1) {
    throw invalid(`${at} must have exactly one of term, id or members.`);
  }
  if (Object.hasOwn(entity, "term")) text(entity.term, `${at}.term`);
  if (Object.hasOwn(entity, "id")) text(entity.id, `${at}.id`);
  const members = Object.hasOwn(entity, "members")
    ? list(entity.members, `${at}.members`).map((member, j) => text(object(member, `${at}.members[${j}]`).id, `${at}.members[${j}].id`))
    : [];
  return { ref, kind, members };
}

/**
 * The two boxes when the entity is a device pair this adapter grounds; otherwise the first reason it is not, in this
 * order: not a device pair of two members, a box id that is not a device name or one box twice, a ref an earlier entity
 * used, and a second device pair (the limit is one per request, and a pair that is not admitted does not use it).
 */
function admit(
  { kind, members }: { kind: string; members: string[] },
  repeatsRef: boolean,
  pairTaken: boolean,
): [string, string] | Refusal {
  const [a, b, ...more] = members;
  if (kind !== DEVICE_PAIR || a === undefined || b === undefined || more.length > 0) return REFUSALS.unsupported;
  if (!deviceNames(a, b)) return REFUSALS.invalidBox;
  if (repeatsRef) return REFUSALS.duplicateRef;
  if (pairTaken) return REFUSALS.limit;
  return [a, b];
}

function knowledgeOf(value: unknown): string[] {
  const kinds = list(value, "knowledgeRequired").map((kind, i) => name(kind, `knowledgeRequired[${i}]`));
  if (new Set(kinds).size !== kinds.length) throw invalid("knowledgeRequired must not repeat a kind.");
  return kinds;
}

/** Contract section 10: a cached answer may be used only within the maximum age of every kind it holds. */
function maxAgeOf(ages: Json, kinds: readonly string[]): number {
  if (!Object.hasOwn(ages, "default")) throw invalid("freshness.maxAgeSeconds must have a default.");
  for (const age of Object.values(ages)) wholeNumber(age, "Each freshness.maxAgeSeconds value", 0);
  const ageOf = (kind: string) => (Object.hasOwn(ages, kind) ? ages[kind] : ages.default) as number;
  return Math.min(...kinds.map(ageOf));
}
