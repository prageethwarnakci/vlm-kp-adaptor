import { loadConfig } from "./config.ts";
import { EpistemeClient } from "./episteme-client.ts";
import { createServer } from "./server.ts";

/** One Episteme call may not hold a connection slot for long; the build's own budget aborts it sooner if need be. */
const EPISTEME_CALL_TIMEOUT_MS = 8_000;

const config = loadConfig();
const log = (entry: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const api = new EpistemeClient({
  baseUrl: config.episteme.baseUrl,
  ontologyId: config.episteme.ontologyId,
  apiKey: config.episteme.apiKey,
  maxConcurrent: config.episteme.maxConcurrent,
  maxQueued: config.limits.maxQueued,
  timeoutMs: EPISTEME_CALL_TIMEOUT_MS,
});

let shuttingDown = false;
const server = createServer({
  api,
  cacheTtlMs: config.cacheTtlMs,
  token: config.adapterToken,
  log,
  isShuttingDown: () => shuttingDown,
  budgetMs: config.limits.budgetMs,
  buildLifetimeMs: config.limits.buildLifetimeMs,
  maxBuilds: config.limits.maxBuilds,
  maxResponseBytes: config.limits.maxResponseBytes,
});

server.listen(config.port, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  log({ msg: "listening", port, auth: Boolean(config.adapterToken), ...config.limits });
});

// On a stop signal /ready turns 503 first, then the server stops taking connections and exits once in-flight requests
// finish, or after 10 s at most.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log({ msg: "shutting down", signal });
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
