import type { Link, LinkState, ServiceHealth, ServiceStatus, StatusScope } from "./types.ts";

/**
 * Episteme stores no service-level up/down flag. The only up/down data is on physical interfaces
 * (T-Live, read daily). Each interface carrying a service is one link:
 *
 *   UP     operationalState is Up
 *   FAULT  operationally Down while administratively Up (should be up, is not)
 *   OFF    administratively Shutdown (deliberately switched off, never counted as a fault)
 */
export function classifyLink(link: Link): LinkState {
  if (link.operationalState === "Up") return "UP";
  if (link.administrativeState === "Shutdown") return "OFF";
  return "FAULT";
}

/** Above this many links a service spans many sites, so a fault may not be near the old boxes. */
const WIDE_SERVICE_LINKS = 10;

/**
 * Roll the links of one service up into a service status:
 *
 *   WORKING   at least one link UP and none FAULT
 *   DEGRADED  some UP and some FAULT
 *   DOWN      none UP and at least one FAULT
 *   OFF       every link is OFF
 *   UNKNOWN   no link data
 *
 * `scope` only changes the wording of the meaning: OWN_INTERFACES talks about "this box".
 */
export function rollUp(links: readonly Link[], scope: StatusScope = "SERVICE_LINKS"): ServiceHealth {
  let up = 0;
  let fault = 0;
  let off = 0;
  const faultInterfaces: Link[] = [];

  for (const link of links) {
    const state = classifyLink(link);
    if (state === "UP") up++;
    else if (state === "OFF") off++;
    else {
      fault++;
      faultInterfaces.push(link);
    }
  }

  const total = links.length;
  const status: ServiceStatus =
    total === 0
      ? "UNKNOWN"
      : fault === 0 && up > 0
        ? "WORKING"
        : fault > 0 && up > 0
          ? "DEGRADED"
          : fault > 0
            ? "DOWN"
            : "OFF";

  const counts = { total, up, fault, off };
  return { status, meaning: meaningOf(status, counts, scope), links: counts, faultInterfaces };
}

function meaningOf(
  status: ServiceStatus,
  c: { total: number; up: number; fault: number; off: number },
  scope: StatusScope,
): string {
  const ofBox = scope === "OWN_INTERFACES" ? " of this box" : "";
  switch (status) {
    case "UNKNOWN":
      return scope === "OWN_INTERFACES"
        ? "No link data: no interface of this box is recorded as carrying the service, so working or not cannot be told from Episteme."
        : "No link data: this service does not reach an LPE interface that T-Live reads, so working or not cannot be told from Episteme.";
    case "WORKING":
      return (
        `All ${c.up} active link(s)${ofBox} carrying it are up` +
        (c.off > 0 ? `; ${c.off} link(s) are deliberately shut down and ignored.` : ".")
      );
    case "DEGRADED":
      return (
        `Of ${c.up + c.fault} active link(s)${ofBox} carrying it, ${c.up} up and ${c.fault} down although they should be up.` +
        (scope === "SERVICE_LINKS" && c.total > WIDE_SERVICE_LINKS
          ? ` It spans ${c.total} links, so these faults may be at other sites.`
          : "")
      );
    case "DOWN":
      return `No active link${ofBox} carrying it is up: ${c.fault} link(s) down although they should be up.`;
    case "OFF":
      return `Every link${ofBox} carrying it is deliberately shut down (admin Shutdown): it is switched off, not faulted.`;
  }
}
