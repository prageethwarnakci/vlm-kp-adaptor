// HTTP for the Intelligence Adapter Contract v1: its one call, POST /intelligence/v1/knowledge, plus the /health and
// /ready probes. The binding endpoint is /intelligence/v1 and II MS adds knowledge to it (contract section 3, Call);
// the endpoint itself answers no call, so it is a 404 like any unknown route. A request body is plain or gzip JSON of
// at most 1 MiB; an answer is compact JSON within the decoded size cap, gzip-compressed when the caller accepts it.
// The bearer token is checked before the body is read.
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { DEFAULT_LIMITS } from "./config.ts";
import { parseResolveRequest } from "./contract-request.ts";
import { AdapterError, badRequest, loggableError } from "./errors.ts";
import { Resolver } from "./resolver.ts";
import type { EpistemeApi } from "./types.ts";

export interface ServerDeps {
  api: EpistemeApi;
  /** The result-cache TTL; also each answer's kpVersion.validForSeconds. */
  cacheTtlMs: number;
  /** When set, POST /intelligence/v1/knowledge needs `Authorization: Bearer <token>`. */
  token?: string | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** The clock for generation times and cache ages. */
  now?: (() => Date) | undefined;
  /** True once the adapter is shutting down: /ready then answers 503. */
  isShuttingDown?: (() => boolean) | undefined;
  /** How long a caller waits for a build; the default keeps the answer within a 10 s caller timeout. */
  budgetMs?: number | undefined;
  /**
   * How long a build may run in all, carrying on in the background once its callers' budgets run out; then it is
   * aborted with every Episteme call it holds or queues.
   */
  buildLifetimeMs?: number | undefined;
  /** The most distinct builds in flight at once; a new pair beyond it is answered `unavailable` at once. */
  maxBuilds?: number | undefined;
  /** The decoded size cap of an answer, in bytes; a bigger answer is cut to whole top-level nodes and is `partial`. */
  maxResponseBytes?: number | undefined;
}

const ROUTE = "/intelligence/v1/knowledge";
const MAX_BODY_BYTES = 1_048_576;

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** problem+json rather than a ResolveResponse. */
  problem?: boolean;
  /** Gzip the body when the caller accepts it. */
  compress?: boolean;
}

export function createServer(deps: ServerDeps): http.Server {
  const log = deps.log ?? (() => {});
  const isShuttingDown = deps.isShuttingDown ?? (() => false);
  const resolver = new Resolver({
    api: deps.api,
    cacheTtlMs: deps.cacheTtlMs,
    now: deps.now ?? (() => new Date()),
    budgetMs: deps.budgetMs ?? DEFAULT_LIMITS.budgetMs,
    buildLifetimeMs: deps.buildLifetimeMs ?? DEFAULT_LIMITS.buildLifetimeMs,
    maxBuilds: deps.maxBuilds ?? DEFAULT_LIMITS.maxBuilds,
    maxResponseBytes: deps.maxResponseBytes ?? DEFAULT_LIMITS.maxResponseBytes,
    log,
  });

  return http.createServer((req, res) => {
    const started = Date.now();
    const path = pathOf(req.url);
    // what the request log adds about a resolve: identity, KP version, outcome; never a credential or a payload
    const context: Record<string, unknown> = {};

    void route(req, path)
      .catch((err: unknown) => problemFor(err, log))
      .then((reply) => write(req, res, reply))
      .catch((err: unknown) => {
        // a fixed message, and values from the allowlist only: an error's own text can quote the request or Episteme
        log({ level: "error", msg: "the answer could not be written", ...loggableError(err) });
        if (!res.headersSent) res.destroy();
      })
      .finally(() => {
        log({ method: req.method, path, status: res.statusCode, ms: Date.now() - started, ...context });
      });

    async function route(request: http.IncomingMessage, at: string): Promise<Reply> {
      if (at === "/health") return probe(request, 200, { status: "ok", message: "The adapter is running." });
      if (at === "/ready") {
        return isShuttingDown()
          ? probe(request, 503, { status: "shutting-down", message: "The adapter is shutting down." })
          : probe(request, 200, { status: "ready", message: "The adapter is ready to answer." });
      }
      if (at !== ROUTE) throw new AdapterError(404, "NOT_FOUND", "No such route.");
      if (request.method !== "POST") return methodNotAllowed("POST");
      authorise(request, deps.token);

      const parsed = parseResolveRequest(await readJson(request));
      const { identity } = parsed;
      Object.assign(context, {
        requestId: identity.requestId,
        correlationId: identity.correlationId,
        intentId: identity.intentId,
      });
      const { body, cache } = await resolver.resolve(parsed);
      Object.assign(context, {
        cache,
        resolveStatus: body.status,
        ...(body.kpVersion ? { kpVersion: { configId: body.kpVersion.configId, version: body.kpVersion.version } } : {}),
      });
      return { status: 200, body, compress: true, headers: cache === "-" ? {} : { "X-Cache": cache } };
    }
  });
}

function probe(req: http.IncomingMessage, status: number, body: { status: string; message: string }): Reply {
  if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  return { status, body };
}

function methodNotAllowed(allow: string): Reply {
  return { ...problemFor(new AdapterError(405, "METHOD_NOT_ALLOWED", `Use ${allow}.`), () => {}), headers: { Allow: allow } };
}

function pathOf(url: string | undefined): string {
  try {
    return new URL(url ?? "/", "http://adapter.local").pathname;
  } catch {
    return "/";
  }
}

function authorise(req: http.IncomingMessage, token: string | undefined): void {
  if (!token) return;
  const header = req.headers.authorization ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  // compare in constant time; a length difference is rejected first because timingSafeEqual needs equal lengths
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AdapterError(401, "UNAUTHORIZED", "Missing or wrong bearer token.");
  }
}

/** The body, decoded and parsed: at most 1 MiB both as sent and after gunzip. */
async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  const encoding = (req.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  let decoded: Buffer;
  if (encoding === "identity" || encoding === "") {
    decoded = raw;
  } else if (encoding === "gzip" || encoding === "x-gzip") {
    try {
      decoded = await gunzipAsync(raw, { maxOutputLength: MAX_BODY_BYTES });
    } catch (err) {
      if ((err as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
      throw badRequest("BAD_GZIP", "The body says Content-Encoding: gzip but is not gzip.");
    }
  } else {
    throw new AdapterError(415, "UNSUPPORTED_ENCODING", "Send the body plain or with Content-Encoding: gzip.");
  }
  try {
    return JSON.parse(decoded.toString("utf8"));
  } catch {
    throw badRequest("BAD_JSON", "The body must be a JSON ResolveRequest.");
  }
}

const tooLarge = () => new AdapterError(413, "BODY_TOO_LARGE", `The body is over ${MAX_BODY_BYTES} bytes.`);

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.off("data", onData);
        req.resume(); // discard the rest; the reply closes the connection
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function problemFor(err: unknown, log: (entry: Record<string, unknown>) => void): Reply {
  const failure = err instanceof AdapterError ? err : undefined;
  // an unexpected error is logged here, with a fixed message and values from the allowlist only, and never sent to
  // the caller
  if (!failure) log({ level: "error", msg: "unexpected error", ...loggableError(err) });
  const status = failure?.status ?? 500;
  const headers: Record<string, string> = {};
  if (status === 401) headers["WWW-Authenticate"] = "Bearer";
  if (status === 413) headers.Connection = "close";
  if (status === 415) headers["Accept-Encoding"] = "gzip";
  return {
    status,
    problem: true,
    headers,
    body: {
      type: "about:blank",
      title: http.STATUS_CODES[status] ?? "Error",
      status,
      code: failure?.code ?? "INTERNAL",
      detail: failure ? failure.message : "Unexpected error.",
    },
  };
}

async function write(req: http.IncomingMessage, res: http.ServerResponse, reply: Reply): Promise<void> {
  if (res.headersSent) return;
  let payload = Buffer.from(JSON.stringify(reply.body));
  const headers: Record<string, string> = {
    "Content-Type": reply.problem ? "application/problem+json; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...reply.headers,
  };
  if (reply.compress) {
    headers.Vary = "Accept-Encoding";
    if (acceptsGzip(req.headers["accept-encoding"])) {
      payload = await gzipAsync(payload);
      headers["Content-Encoding"] = "gzip";
    }
  }
  headers["Content-Length"] = String(payload.length);
  res.writeHead(reply.status, headers);
  res.end(payload);
}

/** Whether Accept-Encoding allows gzip: listed (or `*`) with a quality above zero. */
function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let gzipQuality: number | undefined;
  let anyQuality: number | undefined;
  for (const part of header.split(",")) {
    const [coding = "", ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    const quality = q === undefined ? 1 : Number(q.slice(2)) || 0;
    if (coding === "gzip" || coding === "x-gzip") gzipQuality = quality;
    else if (coding === "*") anyQuality = quality;
  }
  return (gzipQuality ?? anyQuality ?? 0) > 0;
}
