// The in-memory Episteme (helpers.ts FakeApi) behind the HTTP shape of the real API, for the tests that run the real
// EpistemeClient over a scripted fetch: a /freshness, /things or neighbours reply with the about.graphVersion the fake
// reports. Moved here from context-failure-injection.test.ts (issue 24) so that contract-builds.test.ts can use it too;
// importing a test file would register its tests a second time.
import assert from "node:assert/strict";
import type { CallOptions, GraphVersion, NeighbourFilter, Relationship, Thing, WalkFilter } from "../src/types.ts";
import type { FakeApi } from "./helpers.ts";

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The path of a request below `/ontologies/<id>`. */
export const routeOf = (url: URL): string => url.pathname.replace(/^.*\/ontologies\/[^/]+/, "");

/** A readable name for one Episteme request of a build. */
export function labelOf(url: URL): string {
  const route = routeOf(url);
  if (route === "/things") return `lookup of ${String(url.searchParams.get("name"))}`;
  const walk = /^\/things\/([^/]+)\/neighbours$/.exec(route);
  if (walk) return `${String(url.searchParams.get("class"))} at depth ${String(url.searchParams.get("depth"))} from ${String(walk[1])}`;
  return route;
}

const wired = new Map<string, string>();

/**
 * The real client accepts only a kpId of `sha256:` and 8 to 128 hex digits, and the shared fixtures' ids are shorter, so
 * on the wire they are padded with zeros and mapped back when a request names one.
 */
function toWire(kpId: string): string {
  const onWire = `sha256:${kpId.slice("sha256:".length).padStart(8, "0")}`;
  wired.set(onWire, kpId);
  return onWire;
}

const fromWire = (kpId: string): string => wired.get(kpId) ?? kpId;
const thingOnWire = (thing: Thing): Thing => ({ ...thing, kpId: toWire(thing.kpId) });
const edgeOnWire = (edge: Relationship): Relationship => ({ ...edge, from: toWire(edge.from), to: toWire(edge.to) });

/** What the in-memory Episteme answers to one request, in the shape of the real API; `withGraph` false drops `about`. */
export async function serve(api: FakeApi, url: URL, withGraph: boolean): Promise<Response> {
  const route = routeOf(url);
  let graph: GraphVersion | undefined;
  const options: CallOptions = { onGraphVersion: (seen) => void (graph = seen) };
  const about = () => (withGraph && graph ? { about: { graphVersion: graph } } : {});
  if (route === "/freshness") return json({ graph: { dataAsOf: await api.dataAsOf() } });
  if (route === "/things") {
    const device = await api.findDeviceByName(url.searchParams.get("name") ?? "", options);
    return json({ items: device ? [thingOnWire(device)] : [], ...about() });
  }
  const match = /^\/things\/([^/]+)\/neighbours$/.exec(route);
  assert.ok(match, `the fake Episteme has no route ${route}`);
  const kpId = fromWire(decodeURIComponent(match[1] ?? ""));
  const filter: NeighbourFilter = { class: url.searchParams.get("class") ?? "" };
  const depth = Number(url.searchParams.get("depth"));
  if (depth === 1) {
    const things = await api.neighbours(kpId, filter, options);
    return json({ things: things.map(thingOnWire), relationships: [], nextCursor: null, ...about() });
  }
  const walk = await api.walk(kpId, { ...filter, depth: depth as WalkFilter["depth"] }, options);
  return json({ things: walk.things.map(thingOnWire), relationships: walk.relationships.map(edgeOnWire), nextCursor: null, ...about() });
}
