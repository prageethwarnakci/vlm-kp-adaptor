import type { EpistemeApi, NeighbourFilter, Relationship, Thing, Walk, WalkFilter } from "../src/types.ts";

export function thing(kpId: string, cls: string, name: string, fields: Record<string, string> = {}): Thing {
  return { kpId, class: cls, name, fields };
}

/**
 * The graph version Episteme stamps on every /things and neighbours reply, as `about.graphVersion`: a new `id` with
 * every graph load, which may or may not bring a new `dataAsOf`.
 */
export interface GraphVersion {
  id: string;
  loadedAt: string;
  dataAsOf: string | undefined;
}

/**
 * The options these tests pin as the last argument of every EpistemeApi call (src/types.ts does not declare them
 * yet): `signal` aborts the call, so a held or queued call stops and a call with an aborted signal never reaches
 * Episteme; `onGraphVersion` is told the `about.graphVersion` of every reply the call used, each page included, and
 * `undefined` for a reply that carries none.
 */
export interface CallOptions {
  signal?: AbortSignal | undefined;
  onGraphVersion?: ((graphVersion: GraphVersion | undefined) => void) | undefined;
}

/** EpistemeApi with the pinned call options. The real client and the fake both fit it. */
export interface EpistemeApiWithOptions {
  findDeviceByName(name: string, options?: CallOptions): Promise<Thing | undefined>;
  neighbours(kpId: string, filter: NeighbourFilter, options?: CallOptions): Promise<Thing[]>;
  walk(kpId: string, filter: WalkFilter, options?: CallOptions): Promise<Walk>;
  dataAsOf(options?: CallOptions): Promise<string | undefined>;
}

/** One call as the fake saw it. */
export interface CallRecord {
  call: string;
  /** The graph version the call read: the one loaded when the call started. */
  graphId: string;
  /** The adapter gave the call an AbortSignal. */
  hadSignal: boolean;
  /** The signal was already aborted when the call started, so it never reached Episteme (and is not in `calls`). */
  abortedAtStart: boolean;
  /** The call was held (see `holding`). */
  held: boolean;
  /** The call's signal fired while it was held. */
  aborted: boolean;
}

export const DEFAULT_GRAPH: GraphVersion = {
  id: "0f6c1e2a-0000-4000-8000-000000001130",
  loadedAt: "2026-11-30T02:40:00Z",
  dataAsOf: "2026-11-30",
};

/**
 * In-memory Episteme: devices by name, neighbour lists by (kpId, class), walks by (kpId, class, depth). Records every
 * call. `failWith` makes calls fail the way the real client does when Episteme is down.
 *
 * Every reply comes from one graph version: the one loaded when the call started. The call reports it through
 * `onGraphVersion`, and `stamp` can mark the things it returns with it, so a test can tell which load a fact came from.
 * `reload` loads a new graph at once; `reloadDuringNextBuilds` loads each given graph during the next builds, just
 * before a build's first graph read (the first neighbours or walk call after a device lookup).
 *
 * While `holding` is true a new call is held after it starts: it answers only on `release()`, or rejects with its
 * signal's reason when its signal aborts. `holdWhen` holds just the calls it picks the same way, so a build can be
 * stopped part way, after replies that have already named their graph. A call whose signal is already aborted rejects at once and is left out of
 * `calls`, because the real client never sends it.
 */
export class FakeApi implements EpistemeApi, EpistemeApiWithOptions {
  readonly calls: string[] = [];
  readonly log: CallRecord[] = [];
  graph: GraphVersion = { ...DEFAULT_GRAPH };
  holding = false;
  /** Holds each new call it returns true for, as `holding` does for every call. */
  holdWhen: ((call: string) => boolean) | undefined;
  stamp: ((thing: Thing, graph: GraphVersion) => Thing) | undefined;
  private readonly devices = new Map<string, Thing>();
  private readonly edges = new Map<string, Thing[]>();
  private readonly walks = new Map<string, Walk>();
  private readonly held = new Set<{ record: CallRecord; release: () => void }>();
  private readonly reloads: GraphVersion[] = [];
  private lookupSinceGraphRead = false;
  private failure: { error: Error; prefix: string } | undefined;

  /** The data date /freshness reports: the loaded graph's `dataAsOf`. */
  get asOf(): string | undefined {
    return this.graph.dataAsOf;
  }

  set asOf(value: string | undefined) {
    this.graph = { ...this.graph, dataAsOf: value };
  }

  addDevice(device: Thing): void {
    this.devices.set(device.name, device);
  }

  link(from: Thing, cls: string, to: Thing[]): void {
    this.edges.set(`${from.kpId}|${cls}`, to);
  }

  setWalk(from: Thing, cls: string, depth: number, walk: Walk): void {
    this.walks.set(`${from.kpId}|${cls}|${depth}`, walk);
  }

  /** Every later call whose record starts with `prefix` ("" for every call) throws `error`. */
  failWith(error: Error, prefix = ""): void {
    this.failure = { error, prefix };
  }

  recover(): void {
    this.failure = undefined;
  }

  /** A new graph is loaded now: every later call reads it. */
  reload(graph: GraphVersion): void {
    this.graph = graph;
  }

  /** The graph reloads during each of the next builds, one given graph per build, just before its first graph read. */
  reloadDuringNextBuilds(...graphs: GraphVersion[]): void {
    this.reloads.push(...graphs);
  }

  /** Answers every held call. `holding` stays as it is. */
  release(): void {
    const held = [...this.held];
    this.held.clear();
    for (const entry of held) entry.release();
  }

  /** Calls held and not yet released or aborted. */
  get heldCount(): number {
    return this.held.size;
  }

  async findDeviceByName(name: string, options?: CallOptions): Promise<Thing | undefined> {
    return this.answer(`device:${name}`, options, (graph) => this.stamped(this.devices.get(name), graph));
  }

  async neighbours(kpId: string, filter: NeighbourFilter, options?: CallOptions): Promise<Thing[]> {
    return this.answer(`nb:${kpId}:${filter.class}`, options, (graph) =>
      (this.edges.get(`${kpId}|${filter.class}`) ?? []).map((t) => this.stamped(t, graph) as Thing),
    );
  }

  async walk(kpId: string, filter: WalkFilter, options?: CallOptions): Promise<Walk> {
    return this.answer(`walk:${kpId}:${filter.class}:${filter.depth}`, options, (graph) => {
      const walk = this.walks.get(`${kpId}|${filter.class}|${filter.depth}`) ?? { things: [], relationships: [] };
      return { things: walk.things.map((t) => this.stamped(t, graph) as Thing), relationships: walk.relationships };
    });
  }

  async dataAsOf(options?: CallOptions): Promise<string | undefined> {
    return this.answer("asOf", options, (graph) => graph.dataAsOf);
  }

  countCalls(prefix: string): number {
    return this.calls.filter((c) => c.startsWith(prefix)).length;
  }

  private async answer<T>(call: string, options: CallOptions | undefined, read: (graph: GraphVersion) => T): Promise<T> {
    this.reloadBeforeFirstGraphRead(call);
    const graph = this.graph;
    const signal = options?.signal;
    const record: CallRecord = {
      call,
      graphId: graph.id,
      hadSignal: signal !== undefined,
      abortedAtStart: signal?.aborted === true,
      held: false,
      aborted: false,
    };
    this.log.push(record);
    if (signal?.aborted) throw abortReason(signal);
    this.calls.push(call);
    if (this.failure && call.startsWith(this.failure.prefix)) throw this.failure.error;
    const value = read(graph);
    if (this.holding || this.holdWhen?.(call) === true) await this.hold(record, signal);
    options?.onGraphVersion?.({ ...graph });
    return value;
  }

  private reloadBeforeFirstGraphRead(call: string): void {
    if (call.startsWith("device:")) {
      this.lookupSinceGraphRead = true;
    } else if ((call.startsWith("nb:") || call.startsWith("walk:")) && this.lookupSinceGraphRead) {
      this.lookupSinceGraphRead = false;
      const next = this.reloads.shift();
      if (next) this.graph = next;
    }
  }

  private hold(record: CallRecord, signal: AbortSignal | undefined): Promise<void> {
    record.held = true;
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.held.delete(entry);
        record.aborted = true;
        reject(abortReason(signal as AbortSignal));
      };
      const entry = {
        record,
        release: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      this.held.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private stamped(thing: Thing | undefined, graph: GraphVersion): Thing | undefined {
    return thing && this.stamp ? this.stamp(thing, graph) : thing;
  }
}

/** What fetch rejects with when its signal aborts: the signal's reason. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

export function iface(kpId: string, device: string, name: string, oper: string, admin: string): Thing {
  return thing(kpId, "PhysicalInterface", device, {
    deviceName: device,
    interface: name,
    operationalState: oper,
    administrativeState: admin,
  });
}

const rel = (from: Thing, type: string, to: Thing): Relationship => ({ from: from.kpId, type, to: to.kpId });

/**
 * What Episteme returns for an SPE: depth-2 walk Device > Service > PhysicalInterface.
 * `pairs` is each service with every interface carrying it, anywhere in the network.
 */
export function speWalk(root: Thing, pairs: Array<[Thing, Thing[]]>): Walk {
  const things: Thing[] = [];
  const relationships: Relationship[] = [];
  for (const [svc, interfaces] of pairs) {
    things.push(svc, ...interfaces);
    relationships.push(rel(root, "DEVICE_SUPPORTS_SERVICE", svc));
    for (const pi of interfaces) relationships.push(rel(pi, "PHYSICALINTERFACE_SUPPORTS_SERVICE", svc));
  }
  return { things, relationships };
}

/**
 * What Episteme returns for an ASR 9010: depth-2 walk Device > PhysicalInterface > Service.
 * `own` pairs each service with the box's OWN interfaces carrying it. `foreign` adds interfaces of OTHER devices
 * that also carry a service (the box has no edge to them). `ringOnly` lists services reached only through a ring.
 */
export function lpeWalk(
  root: Thing,
  own: Array<[Thing, Thing[]]>,
  extra: { foreign?: Array<[Thing, Thing]>; ringOnly?: Thing[] } = {},
): Walk {
  const things: Thing[] = [];
  const relationships: Relationship[] = [];
  for (const [svc, interfaces] of own) {
    things.push(svc, ...interfaces);
    relationships.push(rel(root, "DEVICE_SUPPORTS_SERVICE", svc));
    for (const pi of interfaces) {
      relationships.push(rel(root, "DEVICE_HAS_PHYSICALINTERFACE", pi), rel(pi, "PHYSICALINTERFACE_SUPPORTS_SERVICE", svc));
    }
  }
  for (const [pi, svc] of extra.foreign ?? []) {
    things.push(pi);
    relationships.push(rel(pi, "PHYSICALINTERFACE_SUPPORTS_SERVICE", svc)); // no DEVICE_HAS_PHYSICALINTERFACE from root
  }
  for (const svc of extra.ringOnly ?? []) {
    things.push(svc);
    relationships.push({ from: "sha256:00ring", type: "SERVICE_INCLUDED_IN_DOMAIN", to: svc.kpId }); // not supported by the box
  }
  return { things, relationships };
}

// ---------------------------------------------------------------------------------------------------------------
// Site fixtures shared by the contract tests: devices, sites and services in the shape Episteme returns them.
// ---------------------------------------------------------------------------------------------------------------

export const SPE_MODEL = "Cisco NCS-55A2-MOD-S";
export const IN_SERVICE = { lifecycleStatus: "In-Service", resourceStatus: "In-Service" };
export const PLANNED = { lifecycleStatus: "Planned", resourceStatus: "Plan-Create" };

export const spe = (kp: string, name: string, f: Record<string, string>) =>
  thing(kp, "Device", name, { manufacturerTypeName: SPE_MODEL, ...f });
export const asr9010 = (kp: string, name: string, f: Record<string, string>) =>
  thing(kp, "Device", name, { manufacturerTypeName: "Cisco ASR-9010", ...f });
export const asr9903 = (kp: string, name: string, f: Record<string, string>) =>
  thing(kp, "Device", name, { manufacturerTypeName: "Cisco ASR-9903", ...f });
export const svc = (kp: string, name: string, f: Record<string, string> = {}) => thing(kp, "Service", name, f);

/** An SPE site (S3NR-like): two old SPEs, three planned SPEs, seven services covering every status. */
export function speSite(api = new FakeApi()) {
  const d201 = spe("sha256:d201", "S3NR-SPE-201", { ...IN_SERVICE, installDate: "2020-12-03" });
  const d202 = spe("sha256:d202", "S3NR-SPE-202", { ...IN_SERVICE, installDate: "2020-12-03" });
  const d203 = spe("sha256:d203", "S3NR-SPE-203", IN_SERVICE); // in service, so not "new"
  const d206 = spe("sha256:d206", "S3NR-SPE-206", PLANNED);
  const d207 = spe("sha256:d207", "S3NR-SPE-207", PLANNED);
  const d208 = spe("sha256:d208", "S3NR-SPE-208", { lifecycleStatus: "Design-Approved", resourceStatus: "Plan-Create" });
  const ast = thing("sha256:a310", "Device", "S3NR-AST-310", { lifecycleStatus: "Planned" }); // planned but not an SPE
  const node = thing("sha256:0c01", "NodeCode", "S3NR");
  const place = thing("sha256:0b01", "Place", "NCOE - NORTHCOTE EXCHANGE", { addressId: "26406", stateCode: "VIC" });

  for (const d of [d201, d202, d203, d206, d207, d208, ast]) api.addDevice(d);
  api.link(d201, "NodeCode", [node]);
  api.link(d202, "NodeCode", [node]);
  api.link(node, "Place", [place]);
  api.link(node, "Device", [d201, d202, d203, d206, d207, d208, ast]);

  const sM = svc("sha256:5000", "SVC-M", { state: "Active", typeDescription: "WIP" });
  const s1 = svc("sha256:5001", "SVC-1", { state: "In Progress", typeDescription: "OVC" });
  const s2 = svc("sha256:5002", "SVC-2", { state: "Active" });
  const s3 = svc("sha256:5003", "SVC-3");
  const s4 = svc("sha256:5004", "SVC-4");
  const s5 = svc("sha256:5005", "SVC-5", { operatingStatus: "Undergoing Change" });
  const s6 = svc("sha256:5006", "SVC-6");
  api.link(d201, "Service", [sM, s1, s3, s4]);
  api.link(d202, "Service", [sM, s2, s5, s6]);
  api.link(d208, "Service", [svc("sha256:5099", "SVC-X")]); // 208 already carries one service

  const piM = iface("sha256:9000", "s3nr-e-701", "TenGigE0/0/0/1", "Up", "Up");
  const pi1 = iface("sha256:9001", "s3nr-e-701", "TenGigE0/0/0/2", "Up", "Up");
  const pi2a = iface("sha256:9002", "s3nr-e-701", "TenGigE0/0/0/3", "Up", "Up");
  const pi2b = iface("sha256:9003", "s3nr-e-702", "TenGigE0/0/0/3", "Up", "Up");
  const pi3 = iface("sha256:9004", "s3nr-e-701", "TenGigE0/0/0/4", "Down", "Shutdown"); // OFF
  const pi4 = iface("sha256:9005", "s3nr-e-701", "TenGigE0/0/0/5", "Down", "Up"); // DOWN
  const pi5a = iface("sha256:9006", "s3nr-e-701", "TenGigE0/0/0/6", "Up", "Up");
  const pi5b = iface("sha256:9007", "s3nr-e-702", "TenGigE0/0/0/6", "Down", "Up"); // DEGRADED
  api.setWalk(d201, "PhysicalInterface", 2, speWalk(d201, [[sM, [piM]], [s1, [pi1]], [s3, [pi3]], [s4, [pi4]]]));
  api.setWalk(d202, "PhysicalInterface", 2, speWalk(d202, [[sM, [piM]], [s2, [pi2a, pi2b]], [s5, [pi5a, pi5b]], [s6, []]])); // s6: UNKNOWN

  return { api, d201, d202, ast, node };
}

/** An ASR 9010 site (S1SO-like): two old 9010s, planned and live ASR 9903s, services with every kind of noise. */
export function lpeSite(api = new FakeApi()) {
  const l701 = asr9010("sha256:1701", "S1SO-E-701", { ...IN_SERVICE, installDate: "2021-06-28" });
  const l702 = asr9010("sha256:1702", "S1SO-E-702", IN_SERVICE);
  const l703 = asr9010("sha256:1703", "S1SO-E-703", IN_SERVICE); // another 9010: never a destination
  const g751 = asr9903("sha256:1751", "S1SO-E-751", { lifecycleStatus: "In-Service", resourceStatus: "Plan-Create" });
  const g752 = asr9903("sha256:1752", "S1SO-E-752", { lifecycleStatus: "In-Service", resourceStatus: "Plan-Create" });
  const g753 = asr9903("sha256:1753", "S1SO-E-753", { lifecycleStatus: "Design-Approved", resourceStatus: "Plan-Create" });
  const g761 = asr9903("sha256:1761", "S1SO-E-761", IN_SERVICE); // already live
  const node = thing("sha256:0c11", "NodeCode", "S1SO");
  const place = thing("sha256:0b11", "Place", "SOPT - SOUTHPORT EXCHANGE", { addressId: "57335", stateCode: "QLD" });

  for (const d of [l701, l702, l703, g751, g752, g753, g761]) api.addDevice(d);
  api.link(l701, "NodeCode", [node]);
  api.link(l702, "NodeCode", [node]);
  api.link(node, "Place", [place]);
  api.link(node, "Device", [l701, l702, l703, g751, g752, g753, g761]);
  api.link(g753, "Service", [svc("sha256:5191", "L-X1")]);
  api.link(g761, "Service", [svc("sha256:5192", "L-X2"), svc("sha256:5193", "L-X3")]);

  const lM = svc("sha256:5100", "L-M", { state: "Active" }); // on both boxes
  const l1 = svc("sha256:5101", "L-1", { state: "Active", typeDescription: "EVC" });
  const l2 = svc("sha256:5102", "L-2"); // no interface of box 701 carries it
  const l3 = svc("sha256:5103", "L-3", { state: "In Progress" });
  const lR = svc("sha256:5104", "L-RING"); // reached only through a ring, not supported by either box

  const pM = iface("sha256:9100", "s1so-e-701", "TenGigE0/0/0/1", "Up", "Up");
  const p1a = iface("sha256:9101", "s1so-e-701", "TenGigE0/0/0/2", "Up", "Up");
  const p1b = iface("sha256:9102", "s1so-e-701", "TenGigE0/0/0/3", "Down", "Shutdown"); // OFF: ignored
  const farDown = iface("sha256:9103", "s9zz-e-701", "TenGigE0/9/0/9", "Down", "Up"); // another device: must not count
  const pM2 = iface("sha256:9104", "s1so-e-702", "TenGigE0/0/0/1", "Down", "Up"); // 702's interface is faulted
  const p3a = iface("sha256:9105", "s1so-e-702", "TenGigE0/0/0/2", "Up", "Up");
  const p3b = iface("sha256:9106", "s1so-e-702", "TenGigE0/0/0/3", "Down", "Up");

  api.link(l701, "Service", []);
  api.setWalk(l701, "Service", 2, lpeWalk(l701, [[lM, [pM]], [l1, [p1a, p1b]], [l2, []]], { foreign: [[farDown, l1]], ringOnly: [lR] }));
  api.setWalk(l702, "Service", 2, lpeWalk(l702, [[lM, [pM2]], [l3, [p3a, p3b]]]));

  return { api, l701, l702, g751, g752, g753, g761, node };
}

/** A site with one old SPE, one old ASR 9010, and planned boxes of both kinds. */
export function mixedSite(options: { plannedSpe: boolean }) {
  const api = new FakeApi();
  const s201 = spe("sha256:2201", "S1MX-SPE-201", IN_SERVICE);
  const l701 = asr9010("sha256:2701", "S1MX-E-701", IN_SERVICE);
  const s206 = spe("sha256:2206", "S1MX-SPE-206", PLANNED);
  const g755 = asr9903("sha256:2755", "S1MX-E-755", { lifecycleStatus: "Design-Approved", resourceStatus: "Plan-Create" });
  const g756 = asr9903("sha256:2756", "S1MX-E-756", { lifecycleStatus: "Design-Approved", resourceStatus: "Plan-Create" });
  const node = thing("sha256:0c21", "NodeCode", "S1MX");
  const siteDevices = [s201, l701, g755, g756, ...(options.plannedSpe ? [s206] : [])];
  for (const d of siteDevices) api.addDevice(d);
  api.link(s201, "NodeCode", [node]);
  api.link(l701, "NodeCode", [node]);
  api.link(node, "Place", [thing("sha256:0b21", "Place", "MIXD - MIXED EXCHANGE", { addressId: "1", stateCode: "NSW" })]);
  api.link(node, "Device", siteDevices);

  const sa = svc("sha256:5201", "MX-SPE-SVC");
  const sb = svc("sha256:5202", "MX-LPE-SVC");
  api.link(s201, "Service", [sa]);
  api.setWalk(s201, "PhysicalInterface", 2, speWalk(s201, [[sa, [iface("sha256:9201", "s1mx-e-701", "TenGigE0/0/0/1", "Up", "Up")]]]));
  api.setWalk(l701, "Service", 2, lpeWalk(l701, [[sb, [iface("sha256:9202", "s1mx-e-701", "TenGigE0/0/0/2", "Down", "Up")]]]));
  return { api };
}

/** How the second link of service UP-1 fails to be placeable, or `none` when every link places. */
export type Unplaceable = "no-device-name" | "no-interface-name" | "none";

/**
 * A pair whose service UP-1 (on the first old box) has one placeable link and, unless `bad` is `none`, one link the
 * adapter cannot place: an interface record with no device name or no interface name. That link is down while
 * administratively up, so counting it would show as a fault. Service UP-2 (on the second old box) has one placeable
 * link. For an ASR 9010 pair the box's own interface is always placed in the box, so only `no-interface-name` applies.
 */
export function unplacedSite(kind: "SPE" | "ASR_9010", bad: Unplaceable) {
  const api = new FakeApi();
  const spePair = kind === "SPE";
  const a = spePair ? spe("sha256:a201", "S1UP-SPE-201", IN_SERVICE) : asr9010("sha256:a701", "S1UP-E-701", IN_SERVICE);
  const b = spePair ? spe("sha256:a202", "S1UP-SPE-202", IN_SERVICE) : asr9010("sha256:a702", "S1UP-E-702", IN_SERVICE);
  const g = spePair ? spe("sha256:a206", "S1UP-SPE-206", PLANNED) : asr9903("sha256:a751", "S1UP-E-751", PLANNED);
  const node = thing("sha256:0c71", "NodeCode", "S1UP");
  for (const d of [a, b, g]) api.addDevice(d);
  api.link(a, "NodeCode", [node]);
  api.link(b, "NodeCode", [node]);
  api.link(node, "Device", [a, b, g]);

  const up1 = svc("sha256:a501", "UP-1", { state: "Active" });
  const up2 = svc("sha256:a502", "UP-2", { state: "Active" });
  const pathDevice = "s1up-e-901";
  const good = iface("sha256:a901", spePair ? pathDevice : "s1up-e-701", "TenGigE0/0/0/1", "Up", "Up");
  const other = iface("sha256:a903", spePair ? pathDevice : "s1up-e-702", "TenGigE0/0/0/2", "Up", "Up");
  const unplaceable =
    bad === "no-device-name"
      ? thing("sha256:a902", "PhysicalInterface", "", { interface: "TenGigE0/0/0/9", operationalState: "Down", administrativeState: "Up" })
      : thing("sha256:a902", "PhysicalInterface", spePair ? pathDevice : "s1up-e-701", {
          deviceName: spePair ? pathDevice : "s1up-e-701",
          operationalState: "Down",
          administrativeState: "Up",
        });
  const upLinks = bad === "none" ? [good] : [good, unplaceable];
  if (spePair) {
    api.link(a, "Service", [up1]);
    api.link(b, "Service", [up2]);
    api.setWalk(a, "PhysicalInterface", 2, speWalk(a, [[up1, upLinks]]));
    api.setWalk(b, "PhysicalInterface", 2, speWalk(b, [[up2, [other]]]));
  } else {
    api.setWalk(a, "Service", 2, lpeWalk(a, [[up1, upLinks]]));
    api.setWalk(b, "Service", 2, lpeWalk(b, [[up2, [other]]]));
  }
  const goodPort = spePair ? `${pathDevice}/TenGigE0/0/0/1` : "S1UP-E-701/TenGigE0/0/0/1";
  return { api, boxes: [a.name, b.name], goodPort };
}

/**
 * A pair (S1LI) with an ordinary service on each old box, OK-1 and OK-2, and two services built to reach the schema's
 * 256-character limit on a resourceId: one whose name is `serviceName` characters long, and PORT-1, carried on an
 * ordinary port and on a port whose id `<device>/<interface>` is `portId` characters long. The device in a port's id
 * is the old box for an ASR 9010 pair and the path device s1li-e-901 for an SPE pair.
 */
export function longIdSite(kind: "SPE" | "ASR_9010", lengths: { serviceName: number; portId: number }) {
  const api = new FakeApi();
  const spePair = kind === "SPE";
  const a = spePair ? spe("sha256:e201", "S1LI-SPE-201", IN_SERVICE) : asr9010("sha256:e701", "S1LI-E-701", IN_SERVICE);
  const b = spePair ? spe("sha256:e202", "S1LI-SPE-202", IN_SERVICE) : asr9010("sha256:e702", "S1LI-E-702", IN_SERVICE);
  const g = spePair ? spe("sha256:e206", "S1LI-SPE-206", PLANNED) : asr9903("sha256:e751", "S1LI-E-751", PLANNED);
  const node = thing("sha256:0c91", "NodeCode", "S1LI");
  for (const d of [a, b, g]) api.addDevice(d);
  api.link(a, "NodeCode", [node]);
  api.link(b, "NodeCode", [node]);
  api.link(node, "Device", [a, b, g]);

  // the device a port's id starts with, and the device name its interface record carries
  const portDevice = spePair ? "s1li-e-901" : a.name;
  const deviceA = spePair ? "s1li-e-901" : "s1li-e-701";
  const deviceB = spePair ? "s1li-e-901" : "s1li-e-702";
  const longService = "LONG-SVC-".padEnd(lengths.serviceName, "S");
  const longInterface = "Bundle-Ether".padEnd(lengths.portId - portDevice.length - 1, "9");

  const ok1 = svc("sha256:e501", "OK-1", { state: "Active" });
  const ok2 = svc("sha256:e502", "OK-2", { state: "Active" });
  const long = svc("sha256:e503", longService, { state: "Active" });
  const port1 = svc("sha256:e504", "PORT-1", { state: "Active" });
  const onA: Array<[Thing, Thing[]]> = [
    [ok1, [iface("sha256:e901", deviceA, "TenGigE0/0/0/1", "Up", "Up")]],
    [long, [iface("sha256:e902", deviceA, "TenGigE0/0/0/2", "Up", "Up")]],
    [port1, [iface("sha256:e903", deviceA, "TenGigE0/0/0/3", "Up", "Up"), iface("sha256:e904", deviceA, longInterface, "Up", "Up")]],
  ];
  const onB: Array<[Thing, Thing[]]> = [[ok2, [iface("sha256:e905", deviceB, "TenGigE0/0/0/5", "Up", "Up")]]];
  if (spePair) {
    api.link(a, "Service", onA.map(([s]) => s));
    api.link(b, "Service", onB.map(([s]) => s));
    api.setWalk(a, "PhysicalInterface", 2, speWalk(a, onA));
    api.setWalk(b, "PhysicalInterface", 2, speWalk(b, onB));
  } else {
    api.setWalk(a, "Service", 2, lpeWalk(a, onA));
    api.setWalk(b, "Service", 2, lpeWalk(b, onB));
  }
  return {
    api,
    boxes: [a.name, b.name],
    longService,
    longPortId: `${portDevice}/${longInterface}`,
    /** PORT-1's ordinary port. */
    shortPortId: `${portDevice}/TenGigE0/0/0/3`,
  };
}
