/** An error the adapter turns into an HTTP problem response; from Episteme, into an `unavailable` answer. */
export class AdapterError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AdapterError";
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (code: string, message: string): AdapterError =>
  new AdapterError(400, code, message);
export const upstream = (code: string, message: string, status = 502): AdapterError =>
  new AdapterError(status, code, message);

/**
 * The codes this adapter gives its own errors: the only codes a log line carries. An error's message, detail, title
 * and stack are never logged, and nor is a code from anywhere else, since it can quote what a caller or Episteme sent.
 */
const ADAPTER_CODES: ReadonlySet<string> = new Set([
  // the Episteme client
  "UPSTREAM_AUTH",
  "UPSTREAM_BAD_JSON",
  "UPSTREAM_BUSY",
  "UPSTREAM_ERROR",
  "UPSTREAM_RATE_LIMITED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_UNREACHABLE",
  "UPSTREAM_UNAVAILABLE",
  "BAD_KPID",
  "TOO_MANY_PAGES",
  // the graph check of a build
  "GRAPH_CHANGED",
  "GRAPH_UNCONFIRMED",
  "NO_DATA_DATE",
  // the resolver's bounds
  "OVER_BUDGET",
  "OVER_LIFETIME",
  "AT_CAPACITY",
  "BUILD_ENDED",
  // the HTTP server and the request reader
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "UNAUTHORIZED",
  "BAD_GZIP",
  "BAD_JSON",
  "BODY_TOO_LARGE",
  "UNSUPPORTED_ENCODING",
  "INVALID_REQUEST",
]);

/** The error categories a log line may name: the language's own error classes and this adapter's. */
const ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  "Error",
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AdapterError",
  "GroundingProblem",
]);

/** What a log line may say about a value: itself when the allowlist holds it, otherwise `unknown`. */
const allowed = (list: ReadonlySet<string>, value: unknown): string => (typeof value === "string" && list.has(value) ? value : "unknown");

/** An error code as a log line may carry it: one of the adapter's own codes, or `unknown`. */
export const loggableCode = (code: unknown): string => allowed(ADAPTER_CODES, code);

/**
 * What a log line may say about an unexpected error: its category and its code, each from a fixed allowlist and
 * otherwise `unknown`. A thrown value that is not an Error is `unknown` on both.
 */
export function loggableError(err: unknown): { error: string; code: string } {
  if (!(err instanceof Error)) return { error: "unknown", code: "unknown" };
  try {
    return { error: allowed(ERROR_CATEGORIES, err.name), code: loggableCode((err as { code?: unknown }).code) };
  } catch {
    // a member that throws when read says nothing either
    return { error: "unknown", code: "unknown" };
  }
}

export type GroundingOutcome = "not-found" | "needs-enrichment";

/**
 * A grounding outcome that is not `ok` (contract section 5): a box Episteme does not hold (`not-found`), or boxes it
 * holds but cannot treat as one migration pair (`needs-enrichment`). It is answered in the body with HTTP 200, and
 * it is never cached.
 */
export class GroundingProblem extends Error {
  readonly outcome: GroundingOutcome;
  /** The issue code, kebab-case. */
  readonly code: string;
  /** The pair members concerned; empty when the problem is the pair as a whole. */
  readonly ids: readonly string[];
  /** What would let the knowledge plane ground the pair. */
  readonly hint: string;

  constructor(outcome: GroundingOutcome, code: string, ids: readonly string[], message: string, hint: string) {
    super(message);
    this.name = "GroundingProblem";
    this.outcome = outcome;
    this.code = code;
    this.ids = ids;
    this.hint = hint;
  }
}
