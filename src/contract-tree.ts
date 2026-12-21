// The resource tree of a ResolveResponse (contract section 4) for one pair: the old boxes with their own ports nested,
// the devices on the SPE services' paths with their ports nested, each service written once at the top level with
// supportedBy and carriedOn containment links, and the planned boxes that can replace the old ones.
//
// Ids: a box is its member id, a service its name, an old ASR 9010's port `<box id>/<interface>`, and a path device
// its interface's device name, with its ports `<device>/<interface>`. A path device whose name matches an old box's id,
// ignoring letter case, is that box: its ports nest there as `<box id>/<interface>`, and a port it shares with the box's
// own interfaces is written once.
//
// A link with no device name (for an SPE's path) or no interface name has no port to sit on. It is left out of the
// tree and of its service's link counts, and counted per service, so the answer can say which services it left out.
//
// No id in the answer is over ID_MAX characters, the schema's limit on a resourceId. A service whose name is longer is
// left out with all its links, so it adds no port and no port counts it. A port whose id would be longer is left out
// with every link to it, so a service that rode on it neither links to it nor counts it among its links, and no path
// device is added for it alone. A planned box whose name is longer is left out. Each is listed once, so the answer
// can say what it left out.
import { rollUp } from "./status.ts";
import type { PairFacts, SourceBox } from "./replacement-service.ts";
import type { Link, Thing } from "./types.ts";

export interface ResourceNode {
  resourceId: string;
  resourceType: "device" | "port" | "service";
  roles?: string[];
  attributes?: Record<string, string>;
  metrics?: { current: { observedAt: string; values: Record<string, number> } };
  relationships?: Array<{ type: "supportedBy" | "carriedOn"; resourceId: string }>;
  contains?: ResourceNode[];
}

/** A service with links that have no port to sit on, and how many distinct link records those are. */
export interface UnplacedLinks {
  service: string;
  links: number;
}

/** A service, port or planned box left out because its id would be over ID_MAX characters. */
export interface TooLongId {
  kind: "service" | "port" | "device";
  id: string;
}

/** The resource tree of a pair, the services whose links could not all be placed in it, and what it left out. */
export interface PairTree {
  resources: ResourceNode[];
  unplaced: UnplacedLinks[];
  /** Ordered by id. */
  tooLong: TooLongId[];
}

interface Port {
  link: Link;
  services: Set<string>;
}

interface Device {
  node: ResourceNode;
  ports: Map<string, Port>;
}

interface Service {
  thing: Thing;
  supportedBy: string[];
  carriedOn: Map<string, Link>;
  /** True while every supporting box is an ASR 9010, judged on its own ports only. */
  ownInterfacesOnly: boolean;
  /**
   * The links that cannot be placed, by their recorded values. Both old boxes can report the same path link of a
   * shared service, so a link is counted once however many boxes report it.
   */
  unplaced: Set<string>;
}

const ATTRIBUTE_MAX = 512;
/** The schema's limit on a resourceId. */
export const ID_MAX = 256;
const naturally = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/**
 * The top-level nodes in answer order: old boxes (request order), path devices, services, planned boxes. Every
 * container comes before the services that link to it.
 */
export function resourcesOf(facts: PairFacts): PairTree {
  const old = new Map(facts.sources.map((box): [string, Device] => [box.id, { node: sourceNode(box, facts.nodeCode), ports: new Map() }]));
  // Interface records can name an old box in another letter case than its member id, so path devices match old boxes
  // ignoring case. The request already rejects two member ids that differ only in case, so the keys cannot collide.
  const oldByName = new Map([...old].map(([id, device]): [string, Device] => [id.toLowerCase(), device]));
  const path = new Map<string, Device>();
  const services = new Map<string, Service>();
  const tooLong = new Map<string, TooLongId>();
  const leaveOut = (kind: TooLongId["kind"], id: string) => void tooLong.set(`${kind}|${id}`, { kind, id });

  /** The device a link's port sits on, known or new: a new path device is added only through `holderOf`. */
  const holderIdOf = (box: SourceBox, link: Link): string | undefined => {
    if (box.kind === "ASR_9010") return box.id;
    if (!link.device) return undefined;
    return oldByName.get(link.device.toLowerCase())?.node.resourceId ?? link.device;
  };
  const holderOf = (box: SourceBox, link: Link): Device => {
    if (box.kind === "ASR_9010") return old.get(box.id) as Device;
    const name = link.device as string;
    const known = oldByName.get(name.toLowerCase()) ?? path.get(name);
    if (known) return known;
    const device: Device = { node: { resourceId: name, resourceType: "device", roles: ["service-path"] }, ports: new Map() };
    path.set(name, device);
    return device;
  };

  for (const box of facts.sources) {
    for (const thing of box.services) {
      if (thing.name.length > ID_MAX) {
        leaveOut("service", thing.name);
        continue;
      }
      const service: Service = services.get(thing.name) ?? {
        thing,
        supportedBy: [],
        carriedOn: new Map(),
        ownInterfacesOnly: true,
        unplaced: new Set<string>(),
      };
      services.set(thing.name, service);
      if (!service.supportedBy.includes(box.id)) service.supportedBy.push(box.id);
      if (box.kind !== "ASR_9010") service.ownInterfacesOnly = false;
      for (const link of box.links.get(thing.name) ?? []) {
        // name the port before adding its device, so a link that is left out never adds an empty path device
        const holderId = link.interface ? holderIdOf(box, link) : undefined;
        if (holderId === undefined || !link.interface) {
          service.unplaced.add(JSON.stringify([link.device, link.interface, link.operationalState, link.administrativeState]));
          continue;
        }
        const portId = `${holderId}/${link.interface}`;
        if (portId.length > ID_MAX) {
          leaveOut("port", portId);
          continue;
        }
        const holder = holderOf(box, link);
        const port = holder.ports.get(portId) ?? { link, services: new Set<string>() };
        holder.ports.set(portId, port);
        port.services.add(thing.name);
        service.carriedOn.set(portId, port.link);
      }
    }
  }

  const devices = [...old.values(), ...[...path.values()].sort((a, b) => naturally(a.node.resourceId, b.node.resourceId))];
  for (const device of devices) nestPorts(device, facts.observedAt);
  const serviceNodes = [...services.values()]
    .sort((a, b) => naturally(a.thing.name, b.thing.name))
    .map((service) => serviceNode(service, facts.observedAt));
  for (const { device } of facts.targets) if (device.name.length > ID_MAX) leaveOut("device", device.name);
  const targets = [...facts.targets]
    .filter(({ device }) => device.name.length <= ID_MAX)
    .sort((a, b) => a.serviceCount - b.serviceCount || naturally(a.device.name, b.device.name))
    .map(({ device, serviceCount }): ResourceNode => ({
      resourceId: device.name,
      resourceType: "device",
      roles: ["migration-target"],
      ...attributes({
        model: device.fields.manufacturerTypeName,
        lifecycleStatus: device.fields.lifecycleStatus,
        resourceStatus: device.fields.resourceStatus,
      }),
      metrics: current(facts.observedAt, { serviceCount }),
    }));

  const unplaced = [...services.values()]
    .filter((service) => service.unplaced.size > 0)
    .sort((a, b) => naturally(a.thing.name, b.thing.name))
    .map((service) => ({ service: service.thing.name, links: service.unplaced.size }));
  const left = [...tooLong.values()].sort((a, b) => naturally(a.id, b.id) || naturally(a.kind, b.kind));
  return { resources: [...devices.map((d) => d.node), ...serviceNodes, ...targets], unplaced, tooLong: left };
}

function sourceNode(box: SourceBox, nodeCode: string): ResourceNode {
  const f = box.device.fields;
  return {
    resourceId: box.id,
    resourceType: "device",
    roles: ["migration-source"],
    ...attributes({
      model: f.manufacturerTypeName,
      lifecycleStatus: f.lifecycleStatus,
      resourceStatus: f.resourceStatus,
      installDate: f.installDate,
      nodeCode,
    }),
  };
}

function nestPorts(device: Device, observedAt: string): void {
  if (device.ports.size === 0) return;
  device.node.contains = [...device.ports.entries()]
    .sort(([a], [b]) => naturally(a, b))
    .map(([id, port]) => ({
      resourceId: id,
      resourceType: "port",
      metrics: current(observedAt, {
        operationallyUp: port.link.operationalState === "Up" ? 1 : 0,
        administrativelyUp: port.link.administrativeState === "Up" ? 1 : 0,
        serviceCount: port.services.size,
      }),
    }));
}

/** A service: its link counts and roll-up over the ports that carry it, linked to its boxes and those ports. */
function serviceNode(service: Service, observedAt: string): ResourceNode {
  const ports = [...service.carriedOn.keys()].sort(naturally);
  const health = rollUp([...service.carriedOn.values()], service.ownInterfacesOnly ? "OWN_INTERFACES" : "SERVICE_LINKS");
  const f = service.thing.fields;
  return {
    resourceId: service.thing.name,
    resourceType: "service",
    ...attributes({
      serviceType: f.typeDescription,
      lifecycleState: f.state,
      operatingStatus: f.operatingStatus,
      linkStatus: health.status,
    }),
    metrics: current(observedAt, {
      linksTotal: health.links.total,
      linksUp: health.links.up,
      linksFault: health.links.fault,
      linksOff: health.links.off,
    }),
    relationships: [
      ...service.supportedBy.map((id) => ({ type: "supportedBy" as const, resourceId: id })),
      ...ports.map((id) => ({ type: "carriedOn" as const, resourceId: id })),
    ],
  };
}

const current = (observedAt: string, values: Record<string, number>) => ({ current: { observedAt, values } });

/** The present values as text attributes, each within the contract's 512 characters; none at all when empty. */
function attributes(values: Record<string, string | null | undefined>): { attributes?: Record<string, string> } {
  const present = Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "");
  if (present.length === 0) return {};
  return { attributes: Object.fromEntries(present.map(([key, value]) => [key, value.slice(0, ATTRIBUTE_MAX)])) };
}
