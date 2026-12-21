/** A thing (node) in the Episteme knowledge graph, as the API returns it. */
export type Fields = Record<string, string | null | undefined>;

export interface Thing {
  kpId: string;
  class: string;
  name: string;
  fields: Fields;
}

export interface Relationship {
  from: string;
  to: string;
  type: string;
}

/** Everything a walk of 1 to 3 steps passed: the things (intermediates included) and the edges between them. */
export interface Walk {
  things: Thing[];
  relationships: Relationship[];
}

export interface NeighbourFilter {
  /** Only walks that end at a thing of this class. */
  class: string;
  /** Only this relationship type. */
  relationship?: string;
}

export interface WalkFilter extends NeighbourFilter {
  depth: 1 | 2 | 3;
}

/**
 * The graph load Episteme stamps on every /things and neighbours reply as `about.graphVersion`. Each load has a new
 * `id`; a reload on the same day keeps the same `dataAsOf`.
 */
export interface GraphVersion {
  id: string;
  loadedAt: string;
  dataAsOf: string | undefined;
}

/** The options every Episteme call takes as its last argument. */
export interface CallOptions {
  /** Aborts the call: a queued call never starts, a running fetch is cancelled, and no retry or next page follows. */
  signal?: AbortSignal | undefined;
  /** Told the graph version of every reply the call used, page by page; `undefined` for a reply that carries none. */
  onGraphVersion?: ((graphVersion: GraphVersion | undefined) => void) | undefined;
}

/** The slice of Episteme this adapter needs. The real client and the test fakes both implement it. */
export interface EpistemeApi {
  findDeviceByName(name: string, options?: CallOptions): Promise<Thing | undefined>;
  /** Everything one step away that matches the filter, with paging already followed. */
  neighbours(kpId: string, filter: NeighbourFilter, options?: CallOptions): Promise<Thing[]>;
  /** A walk of up to `depth` steps, with paging already followed, returning things and edges. */
  walk(kpId: string, filter: WalkFilter, options?: CallOptions): Promise<Walk>;
  /**
   * Date of the data the graph holds (the link states are a daily snapshot), from /freshness. It is not tied to the
   * graph load a build read, so an answer never takes its KP version from it: that comes from the replies' graph
   * version alone.
   */
  dataAsOf(options?: CallOptions): Promise<string | undefined>;
}

/** The kinds of old box the adapter can take. The knowledge plane decides which kind each box is. */
export type BoxKind = "SPE" | "ASR_9010";

/** What an old box is replaced by: an SPE by a planned SPE, an ASR 9010 by a planned ASR 9903. */
export type DestinationKind = "SPE" | "ASR_9903";

/**
 * Where a service's links are taken from:
 *   SERVICE_LINKS    every physical interface carrying the service anywhere along its path (an SPE has none of its own)
 *   OWN_INTERFACES   only the old box's own physical interfaces that carry the service (an ASR 9010 has its own)
 */
export type StatusScope = "SERVICE_LINKS" | "OWN_INTERFACES";

/** One physical interface carrying a service. */
export interface Link {
  device: string | null;
  interface: string | null;
  operationalState: string | null;
  administrativeState: string | null;
}

export type LinkState = "UP" | "FAULT" | "OFF";

export type ServiceStatus = "WORKING" | "DEGRADED" | "DOWN" | "OFF" | "UNKNOWN";

export interface LinkCounts {
  total: number;
  up: number;
  fault: number;
  off: number;
}

export interface ServiceHealth {
  status: ServiceStatus;
  meaning: string;
  links: LinkCounts;
  faultInterfaces: Link[];
}
