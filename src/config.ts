/** The request limits' defaults, shared by the server, the Episteme client and the environment settings. */
export const DEFAULT_LIMITS = {
  /** How long a caller waits for a build; keeps the answer within a 10 s caller timeout. */
  budgetMs: 9_000,
  /**
   * How long a build may run in all, carrying on in the background after its callers' budgets run out; then it is
   * aborted. Set from the slowest profiled pairs (11 to 15 s), with headroom.
   */
  buildLifetimeMs: 30_000,
  /** The most distinct builds in flight at once. */
  maxBuilds: 8,
  /**
   * The most Episteme calls that may wait for a free connection slot at once; one more is refused as busy. At the
   * documented 10 calls a second that is about 3 s of queued work, a third of the budget.
   */
  maxQueued: 32,
  /** The decoded size cap of an answer, 4 MiB: the II MS default (Intelligence Adapter Contract, section 8). */
  maxResponseBytes: 4_194_304,
} as const;

export interface Config {
  episteme: { baseUrl: string; ontologyId: string; apiKey: string; maxConcurrent: number };
  port: number;
  adapterToken: string | undefined;
  cacheTtlMs: number;
  limits: { budgetMs: number; buildLifetimeMs: number; maxBuilds: number; maxQueued: number; maxResponseBytes: number };
}

/** Reads and checks the environment once at start-up, so a bad setting fails fast and clearly. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];

  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is required`);
    return value ?? "";
  };
  const wholeNumber = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return n;
  };

  const apiKey = required("EPISTEME_API_KEY");
  const baseUrl = required("EPISTEME_BASE");
  if (baseUrl) {
    // The client sends the API key on every call, so the base must be TLS. URL parsing lowercases the scheme, so any
    // letter case of "https" passes and nothing else does. The value itself stays out of the message.
    let protocol: string | undefined;
    try {
      protocol = new URL(baseUrl).protocol;
    } catch {
      problems.push("EPISTEME_BASE must be a full URL");
    }
    if (protocol !== undefined && protocol !== "https:") problems.push("EPISTEME_BASE must use https");
  }
  const ontologyId = env.EPISTEME_ONT?.trim() || "1000053";
  const maxConcurrent = wholeNumber("EPISTEME_CONCURRENCY", 2, 1, 4);
  const port = wholeNumber("PORT", 8080, 0, 65535);
  const cacheSeconds = wholeNumber("CACHE_TTL_SECONDS", 600, 0, 86_400);
  const budgetMs = wholeNumber("BUDGET_MS", DEFAULT_LIMITS.budgetMs, 100, 60_000);
  const buildLifetimeMs = wholeNumber("BUILD_LIFETIME_MS", DEFAULT_LIMITS.buildLifetimeMs, 1_000, 120_000);
  // a build that is aborted before its caller stops waiting could never carry on in the background
  if (buildLifetimeMs < budgetMs) problems.push("BUILD_LIFETIME_MS must be at least BUDGET_MS");
  const maxBuilds = wholeNumber("MAX_BUILDS", DEFAULT_LIMITS.maxBuilds, 1, 64);
  const maxQueued = wholeNumber("EPISTEME_MAX_QUEUED", DEFAULT_LIMITS.maxQueued, 1, 1024);
  const maxResponseBytes = wholeNumber("MAX_RESPONSE_BYTES", DEFAULT_LIMITS.maxResponseBytes, 16_384, 67_108_864);

  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join("; ")}`);

  return {
    episteme: { baseUrl, ontologyId, apiKey, maxConcurrent },
    port,
    adapterToken: env.ADAPTER_TOKEN?.trim() || undefined,
    cacheTtlMs: cacheSeconds * 1000,
    limits: { budgetMs, buildLifetimeMs, maxBuilds, maxQueued, maxResponseBytes },
  };
}
