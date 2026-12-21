// The one-pair requests whose answers one-pair-characterisation.test.ts pins (issue 11): each scenario is a fresh
// in-memory Episteme and one or more requests sent in turn to one adapter whose clock is pinned, so the cold answer
// and the warm one (from the result cache) are both recorded. The expected answers are the files of
// test/fixtures/one-pair, recorded from the adapter before it answered several entities; they are never edited to
// follow a change of behaviour.
import { upstream } from "../src/errors.ts";
import { postResolve, type Reply, type ResolveRequestBody, resolveRequest, startAdapter } from "./contract-helpers.ts";
import { type FakeApi, IN_SERVICE, lpeSite, mixedSite, spe, speSite, thing } from "./helpers.ts";

/** The pinned clock: generatedAt of every answer, and the cache's ages. */
export const NOW = new Date("2026-12-10T00:00:00.000Z");

const SPE = ["S3NR-SPE-201", "S3NR-SPE-202"] as const;
const ASR = ["S1SO-E-701", "S1SO-E-702"] as const;

export interface Step {
  /** The fixture file's name, without .json. */
  name: string;
  request: ResolveRequestBody;
}

export interface Scenario {
  name: string;
  api: FakeApi;
  /** The adapter's decoded size cap, in bytes; the default of the adapter when absent. */
  maxResponseBytes?: number;
  steps: Step[];
}

export interface Recorded {
  name: string;
  /** The X-Cache header, or null when the answer has none. */
  xCache: string | null;
  /** The decoded body exactly as the adapter wrote it. */
  text: string;
}

/** Fresh fakes every call, so each run starts from the same data and an empty cache. */
export function scenarios(): Scenario[] {
  const step = (name: string, boxes: readonly string[], options: Parameters<typeof resolveRequest>[1] = {}): Step => ({
    name,
    request: resolveRequest(boxes, { requestId: `req-${name}`, correlationId: `corr-${name}`, ...options }),
  });

  const differentSites = speSite().api;
  const far = spe("sha256:f201", "S5SA-SPE-201", IN_SERVICE);
  differentSites.addDevice(far);
  differentSites.link(far, "NodeCode", [thing("sha256:0c02", "NodeCode", "S5SA")]);

  const kind = speSite();
  kind.api.link(kind.ast, "NodeCode", [kind.node]); // same site, so the box kind is the only problem

  const down = speSite().api;
  down.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));

  const withSla = step("unsupported-knowledge", SPE);
  withSla.request.knowledgeRequired = [...withSla.request.knowledgeRequired, "sla"];

  return [
    {
      name: "asr-cached-ok",
      api: lpeSite().api,
      steps: [step("asr-cached-ok-cold", ASR, { mode: "cached-ok" }), step("asr-cached-ok-warm", ASR, { mode: "cached-ok" })],
    },
    {
      name: "spe-fresh-required",
      api: speSite().api,
      steps: [step("spe-fresh-required-cold", SPE, { mode: "fresh-required" }), step("spe-fresh-required-warm", SPE, { mode: "fresh-required" })],
    },
    { name: "spe-members-swapped", api: speSite().api, steps: [step("spe-members-swapped", [SPE[1], SPE[0]])] },
    { name: "mixed-pair", api: mixedSite({ plannedSpe: true }).api, steps: [step("mixed-pair", ["S1MX-SPE-201", "S1MX-E-701"])] },
    { name: "box-missing", api: speSite().api, steps: [step("box-missing", [SPE[0], "S3NR-SPE-299"])] },
    { name: "unsupported-box-kind", api: kind.api, steps: [step("unsupported-box-kind", [SPE[0], "S3NR-AST-310"])] },
    { name: "different-sites", api: differentSites, steps: [step("different-sites", [SPE[0], "S5SA-SPE-201"])] },
    { name: "truncated", api: lpeSite().api, steps: [step("truncated", ASR, { maxCandidates: 5 })] },
    { name: "unsupported-knowledge", api: speSite().api, steps: [withSla] },
    { name: "unavailable", api: down, steps: [step("unavailable", SPE)] },
    {
      // a cap under every grounded answer of the pair, so the fixed response-too-large answer is sent; the knowledge is
      // still looked up and cached, so the cold answer has the header of a build and the warm one of the cache
      name: "response-too-large",
      api: speSite().api,
      maxResponseBytes: 1_000,
      steps: [step("response-too-large-cold", SPE), step("response-too-large-warm", SPE)],
    },
  ];
}

/** Sends the scenario's requests in turn to one adapter (gzip accepted, as in production) and records every answer. */
export async function record(scenario: Scenario): Promise<Recorded[]> {
  const adapter = await startAdapter({ api: scenario.api, now: () => NOW, maxResponseBytes: scenario.maxResponseBytes });
  try {
    const recorded: Recorded[] = [];
    for (const { name, request } of scenario.steps) {
      const reply: Reply = await postResolve(adapter.base, request, { acceptGzip: true });
      if (reply.status !== 200) throw new Error(`${name}: expected HTTP 200, got ${reply.status}: ${reply.text.slice(0, 160)}`);
      const cache = reply.headers["x-cache"];
      recorded.push({ name, xCache: typeof cache === "string" ? cache : null, text: reply.text });
    }
    return recorded;
  } finally {
    await adapter.close();
  }
}
