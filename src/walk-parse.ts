import type { Link, Thing, Walk } from "./types.ts";

export interface BoxServices {
  services: Thing[];
  /** Links per service name. A service with no entry has no link data. */
  links: Map<string, Link[]>;
}

const DEVICE_SUPPORTS_SERVICE = "DEVICE_SUPPORTS_SERVICE";
const DEVICE_HAS_PHYSICALINTERFACE = "DEVICE_HAS_PHYSICALINTERFACE";
const PHYSICALINTERFACE_SUPPORTS_SERVICE = "PHYSICALINTERFACE_SUPPORTS_SERVICE";

const byId = (things: Thing[]): Map<string, Thing> => new Map(things.map((t) => [t.kpId, t]));

export function toLink(thing: Thing): Link {
  const f = thing.fields;
  return {
    device: f.deviceName ?? null,
    interface: f.interface ?? null,
    operationalState: f.operationalState ?? null,
    administrativeState: f.administrativeState ?? null,
  };
}

function addLink(map: Map<string, Map<string, Link>>, service: string, pi: Thing): void {
  let links = map.get(service);
  if (!links) map.set(service, (links = new Map()));
  links.set(pi.kpId, toLink(pi));
}

const finish = (raw: Map<string, Map<string, Link>>): Map<string, Link[]> =>
  new Map([...raw].map(([service, links]) => [service, [...links.values()]]));

/**
 * ASR 9010: from a depth-2 walk Device > PhysicalInterface > Service, the services THIS box supports and,
 * for each, the box's OWN interfaces that carry it. A service that only shows up through a shared ring
 * (no DEVICE_SUPPORTS_SERVICE edge from the box) is not the box's, and an interface of another device
 * (no DEVICE_HAS_PHYSICALINTERFACE edge from the box) is not counted.
 */
export function ownInterfaceLinks(rootKpId: string, walk: Walk): BoxServices {
  const things = byId(walk.things);
  const serviceIds = new Set<string>();
  const ownInterfaces = new Set<string>();
  for (const r of walk.relationships) {
    if (r.from !== rootKpId) continue;
    if (r.type === DEVICE_SUPPORTS_SERVICE) serviceIds.add(r.to);
    else if (r.type === DEVICE_HAS_PHYSICALINTERFACE) ownInterfaces.add(r.to);
  }

  const raw = new Map<string, Map<string, Link>>();
  for (const r of walk.relationships) {
    if (r.type !== PHYSICALINTERFACE_SUPPORTS_SERVICE || !ownInterfaces.has(r.from) || !serviceIds.has(r.to)) continue;
    const pi = things.get(r.from);
    const svc = things.get(r.to);
    if (pi && svc) addLink(raw, svc.name, pi);
  }

  const services = [...serviceIds].map((id) => things.get(id)).filter((t): t is Thing => t !== undefined);
  return { services, links: finish(raw) };
}

/**
 * SPE: an SPE has no interfaces of its own, so each of its services is judged from every physical
 * interface carrying it anywhere along its path. `walk` is a depth-2 walk Device > Service > PhysicalInterface.
 */
export function serviceLinks(services: Thing[], walk: Walk): Map<string, Link[]> {
  const things = byId(walk.things);
  const wanted = new Map(services.map((s) => [s.kpId, s]));
  const raw = new Map<string, Map<string, Link>>();
  for (const r of walk.relationships) {
    if (r.type !== PHYSICALINTERFACE_SUPPORTS_SERVICE) continue;
    const svc = wanted.get(r.to);
    const pi = things.get(r.from);
    if (svc && pi) addLink(raw, svc.name, pi);
  }
  return finish(raw);
}
