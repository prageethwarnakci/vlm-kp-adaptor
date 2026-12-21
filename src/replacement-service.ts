import { detectKind, isBoxOfKind, isNewBox, LEGACY_LPE_MODEL, replacementKind } from "./boxes.ts";
import { GroundingProblem, upstream } from "./errors.ts";
import type { BoxKind, CallOptions, EpistemeApi, GraphVersion, Link, Thing, Walk } from "./types.ts";
import { ownInterfaceLinks, serviceLinks } from "./walk-parse.ts";

const SERVICES = { class: "Service", relationship: "DEVICE_SUPPORTS_SERVICE" } as const;
const NONE: Walk = { things: [], relationships: [] };
/** An RFC 3339 full-date: year, month and day. */
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** An RFC 3339 date-time: full-date, time with an optional fraction of seconds, and Z or a numeric offset. */
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-](\d{2}):(\d{2}))$/i;
/** The most fraction-of-second digits an emitted date-time keeps: milliseconds. */
const FRACTION_DIGITS = 3;
/** The longest data date taken, trimmed. A deliberate bound: it keeps kpVersion.version under 256, so a valid date-time with a longer fraction is refused. */
const DATA_DATE_MAX = 64;
/** Days in each month of a common year; February has 29 in a leap year. */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** An old box of the pair, with its services and, per service name, the links that carry it. */
export interface SourceBox {
  /** The pair member id the request named. */
  id: string;
  device: Thing;
  kind: BoxKind;
  services: Thing[];
  links: Map<string, Link[]>;
}

/** A planned box at the site that can replace an old box. */
export interface TargetBox {
  device: Thing;
  /** Services the box already carries. */
  serviceCount: number;
}

/** The build read more than one graph load: a rebuild can give an answer from one graph. */
export const GRAPH_CHANGED = "GRAPH_CHANGED";
/** A reply carried no graph version, so the build cannot be shown to come from one graph. */
export const GRAPH_UNCONFIRMED = "GRAPH_UNCONFIRMED";

/** What Episteme holds about one pair, all from one graph load. */
export interface PairFacts {
  /** The data date of the graph every fact came from: the KP version. */
  dataDate: string;
  /** The id of that graph load. */
  graphId: string;
  /** The data date as an RFC 3339 date-time, for `observedAt`. */
  observedAt: string;
  nodeCode: string;
  /** The two old boxes, in request order. */
  sources: SourceBox[];
  targets: TargetBox[];
}

export interface ReplacementServiceDeps {
  api: EpistemeApi;
}

/** One lookup of the first box: what it found and the graph version its reply named. */
export interface Probe {
  device: Thing | undefined;
  graphVersion: GraphVersion | undefined;
}

export interface LoadHooks {
  /** The first box's lookup, already made: the build uses it rather than looking the box up again. */
  probe?: Probe | undefined;
  /** Told the graph version of every reply the build reads, in the order they arrive. */
  onGraphVersion?: ((graphVersion: GraphVersion | undefined) => void) | undefined;
}

/**
 * Given two old boxes, sequences the Episteme calls and returns the facts of the pair: each old box with its services
 * and their links, and the planned boxes at the same site that can replace them.
 *
 * The input is a current mirrored pair. The knowledge plane decides what it is: two ASR 9010s, two SPEs or one of
 * each, so this does not check pairing or insist on a kind. It only finds out what kind each box is, to pick the right
 * rules for it. Both boxes must be at the same site.
 *
 *   1. both boxes                        3. every device at the site, and each box's services and links
 *   2. their node code: the same site    4. the planned replacements of each kind at the site
 *
 * Every Episteme reply names the graph load it was read from. The facts count only when every reply names the same
 * one: a build that read two loads fails with GRAPH_CHANGED, and one with a reply that names none fails with
 * GRAPH_UNCONFIRMED. The data date is that graph's own, and every reply's version must carry the same one: a version
 * with no data date, or a different one under the same load, leaves the build unconfirmed too (GRAPH_UNCONFIRMED).
 * /freshness reports a date that is not tied to the graph the facts came from, so it is never read here. A grounding
 * problem is checked the same way, every date included, before it is given, since it is a fact about the graph too:
 * from replies that do not agree on one dated graph version it is GRAPH_UNCONFIRMED instead.
 */
export class ReplacementService {
  private readonly api: EpistemeApi;

  constructor(deps: ReplacementServiceDeps) {
    this.api = deps.api;
  }

  /** One lookup of the first box, which reads the graph version Episteme has loaded now. */
  async probe(boxA: string, signal?: AbortSignal): Promise<Probe> {
    let graphVersion: GraphVersion | undefined;
    const device = await this.api.findDeviceByName(boxA, { signal, onGraphVersion: (seen) => void (graphVersion = seen) });
    return { device, graphVersion };
  }

  /**
   * The facts of the pair, all from one graph load. `signal` aborts every Episteme call the build makes or queues.
   * With `hooks.probe` the first box's lookup is that probe, so it counts as the build's first reply.
   */
  async load(boxA: string, boxB: string, signal?: AbortSignal, hooks: LoadHooks = {}): Promise<PairFacts> {
    const seen: Array<GraphVersion | undefined> = hooks.probe ? [hooks.probe.graphVersion] : [];
    const onGraphVersion = (graphVersion: GraphVersion | undefined) => {
      seen.push(graphVersion);
      hooks.onGraphVersion?.(graphVersion);
    };
    const options: CallOptions = { signal, onGraphVersion };
    let facts: Facts;
    try {
      facts = await this.gather(boxA, boxB, options, hooks.probe);
    } catch (err) {
      // a grounding problem is a fact about the graph too: it counts only from one dated graph load
      if (err instanceof GroundingProblem) datedGraph(seen);
      throw err;
    }
    const { graph, asOf, observedAt } = datedGraph(seen);
    return { ...facts, dataDate: asOf, graphId: graph.id, observedAt };
  }

  private async gather(boxA: string, boxB: string, options: CallOptions, probe: Probe | undefined): Promise<Facts> {
    // 1. both boxes at once, or only the second when the first was already looked up by the probe
    const [deviceA, deviceB] = await Promise.all([
      probe ? probe.device : this.api.findDeviceByName(boxA, options),
      this.api.findDeviceByName(boxB, options),
    ]);
    const [a, b] = boxesOf([boxA, deviceA], [boxB, deviceB]);

    // 2. the site is the node code a box hangs off; both boxes must be at the same one
    const [nodeA, nodeB] = await Promise.all([this.nodeCodeOf(a.device, options), this.nodeCodeOf(b.device, options)]);
    if (!nodeA || !nodeB) {
      const ids = [...(nodeA ? [] : [a.id]), ...(nodeB ? [] : [b.id])];
      throw new GroundingProblem(
        "needs-enrichment",
        "no-site",
        ids,
        `${ids.join(" and ")} ${ids.length > 1 ? "have" : "has"} no node code, so the site is unknown.`,
        "Record the node code of each box.",
      );
    }
    if (nodeA.name !== nodeB.name) {
      throw new GroundingProblem(
        "needs-enrichment",
        "different-sites",
        [],
        `${a.id} (${nodeA.name}) and ${b.id} (${nodeB.name}) are not at the same site.`,
        "Give two boxes at the same site.",
      );
    }

    // 3. every device at the site, and each box's services with their links
    const [siteDevices, loadedA, loadedB] = await Promise.all([
      this.api.neighbours(nodeA.kpId, { class: "Device" }, options),
      this.loadBox(a, options),
      this.loadBox(b, options),
    ]);

    // 4. planned boxes of the kinds the old boxes need, with the services each already carries
    const oldNames = new Set([a.device.name, b.device.name]);
    const kinds = [...new Set([a.kind, b.kind].map(replacementKind))];
    const planned = siteDevices.filter(
      (d) => !oldNames.has(d.name) && isNewBox(d) && kinds.some((kind) => isBoxOfKind(d, kind)),
    );
    const targets = await Promise.all(
      planned.map(async (device) => ({ device, serviceCount: (await this.api.neighbours(device.kpId, SERVICES, options)).length })),
    );

    return { nodeCode: nodeA.name, sources: [loadedA, loadedB], targets };
  }

  private async nodeCodeOf(device: Thing, options: CallOptions): Promise<Thing | undefined> {
    const [node] = await this.api.neighbours(device.kpId, { class: "NodeCode" }, options);
    return node;
  }

  /**
   * A box's services and the links of each. An ASR 9010 has its own interfaces: one depth-2 walk gives the services
   * and the box's own interfaces carrying them. An SPE has none: its services come from a depth-1 call and the links
   * of each from one depth-2 walk Device > Service > PhysicalInterface.
   */
  private async loadBox(box: Box, options: CallOptions): Promise<SourceBox> {
    if (box.kind === "ASR_9010") {
      const walk = await this.api.walk(box.device.kpId, { class: "Service", depth: 2 }, options);
      return { ...box, ...ownInterfaceLinks(box.device.kpId, walk) };
    }
    const services = await this.api.neighbours(box.device.kpId, SERVICES, options);
    const walk =
      services.length > 0 ? await this.api.walk(box.device.kpId, { class: "PhysicalInterface", depth: 2 }, options) : NONE;
    return { ...box, services, links: serviceLinks(services, walk) };
  }
}

/** Both boxes found and of a kind the adapter can take, or the grounding problem. */
type Box = Omit<SourceBox, "services" | "links">;

/** The facts before the graph check gives them their graph and data date. */
type Facts = Omit<PairFacts, "dataDate" | "graphId" | "observedAt">;

/**
 * The one dated graph version every reply came from: every reply names the same load and carries the same data date.
 * GRAPH_UNCONFIRMED or GRAPH_CHANGED when there is not exactly one load. GRAPH_UNCONFIRMED when any reply's version
 * carries no data date, or two carry different ones, since the facts then have no one KP version. NO_DATA_DATE when
 * the one date they all carry is not usable as one: longer than DATA_DATE_MAX characters, not an RFC 3339 date or
 * date-time, or not a real day and time. The grounding path calls this too, so every outcome is refused before caching.
 */
function datedGraph(seen: ReadonlyArray<GraphVersion | undefined>): { graph: GraphVersion; asOf: string; observedAt: string } {
  const graph = oneGraph(seen);
  // every reply's date is checked, not only the first one's: whichever reply arrives first must not decide it
  const asOf = graph.dataAsOf?.trim();
  if (!asOf || seen.some((version) => !version?.dataAsOf?.trim())) {
    throw upstream(GRAPH_UNCONFIRMED, "A graph version carried no data date, so the facts cannot be given a KP version.");
  }
  if (seen.some((version) => version?.dataAsOf?.trim() !== asOf)) {
    throw upstream(
      GRAPH_UNCONFIRMED,
      "Replies naming one graph load carried different data dates, so the facts have no one KP version.",
    );
  }
  const observedAt = observedAtOf(asOf);
  if (observedAt === undefined) {
    throw upstream("NO_DATA_DATE", "Episteme did not report a usable date for its data.");
  }
  return { graph, asOf, observedAt };
}

/** The one graph load every reply came from; GRAPH_UNCONFIRMED or GRAPH_CHANGED when there is not exactly one. */
function oneGraph(seen: ReadonlyArray<GraphVersion | undefined>): GraphVersion {
  const [first] = seen;
  if (first === undefined || seen.some((graph) => graph === undefined)) {
    throw upstream(GRAPH_UNCONFIRMED, "An Episteme reply named no graph version, so the facts cannot be tied to one graph.");
  }
  if (seen.some((graph) => graph?.id !== first.id)) {
    throw upstream(GRAPH_CHANGED, "Episteme loaded a new graph while the answer was being built.", 503);
  }
  return first;
}

function boxesOf(...found: [[string, Thing | undefined], [string, Thing | undefined]]): [Box, Box] {
  const missing = found.filter(([, device]) => !device).map(([id]) => id);
  if (missing.length > 0) {
    throw new GroundingProblem(
      "not-found",
      "box-not-found",
      missing,
      `Episteme has no device named ${missing.join(" or ")}.`,
      "Give the exact device names.",
    );
  }
  const boxes = found.map(([id, device]) => ({ id, device: device as Thing, kind: detectKind(device as Thing) }));
  const unsupported = boxes.filter((box) => box.kind === undefined);
  if (unsupported.length > 0) {
    const models = unsupported.map((box) => `${box.id} (model ${box.device.fields.manufacturerTypeName ?? "unknown"})`);
    throw new GroundingProblem(
      "needs-enrichment",
      "unsupported-box-kind",
      unsupported.map((box) => box.id),
      `${models.join(" and ")}: neither an SPE (-SPE- in its name) nor a ${LEGACY_LPE_MODEL}.`,
      "Give two SPEs, two ASR 9010s or one of each.",
    );
  }
  const [a, b] = boxes.map((box): Box => ({ id: box.id, device: box.device, kind: box.kind as BoxKind }));
  return [a as Box, b as Box];
}

/**
 * The data date as an RFC 3339 date-time: a bare date is midnight UTC. Undefined when it is neither, when it is longer
 * than DATA_DATE_MAX characters, or when its fields are not a real date and time. Each field is checked here rather
 * than through `Date`, which rolls an impossible day over into the next month (2026-02-30 becomes 2 March), so a date
 * that is not on the calendar would pass and reach `observedAt` as given.
 *
 * A date-time is given as it came, except that a fraction of seconds longer than milliseconds is cut to 3 digits,
 * never rounded. RFC 3339 allows any length, but the contract's date-time check reads the seconds and fraction as one
 * number, so 59.999999999999999999 reads as 60 and is refused; cutting keeps the instant in its own second.
 */
function observedAtOf(asOf: string): string | undefined {
  const value = asOf.trim();
  // RFC 3339 puts no bound on a fraction, and the whole value becomes kpVersion.version, so its length is bounded here
  if (value.length > DATA_DATE_MAX) return undefined;
  const date = DATE.exec(value);
  if (date) return onCalendar(date) ? `${value}T00:00:00Z` : undefined;
  const dateTime = DATE_TIME.exec(value);
  if (!dateTime || !onCalendar(dateTime) || !onClock(dateTime)) return undefined;
  const fraction = dateTime[7] ?? "";
  // the fraction is the only "." in a date-time, so this replaces just its digits
  return fraction.length > FRACTION_DIGITS ? value.replace(`.${fraction}`, `.${fraction.slice(0, FRACTION_DIGITS)}`) : value;
}

/** Whether the year, month and day matched first are a day on the calendar, leap years as in RFC 3339 appendix C. */
function onCalendar(fields: RegExpExecArray): boolean {
  const [year = 0, month = 0, day = 0] = fields.slice(1, 4).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0); // 0 days for month 00 or 13 and up
  return day >= 1 && day <= days;
}

/**
 * Whether the time and offset matched after the date are in range: hour 00-23, minute and second 00-59, and an
 * offset of at most 23:59 (Z has none). A leap second (second 60) is refused: a data date has no cause to carry one,
 * so it fails closed rather than being given as `observedAt`.
 */
function onClock(fields: RegExpExecArray): boolean {
  // hour, minute and second, then the offset hour and minute; the fraction, group 7, has no range to check
  const [hour = 0, minute = 0, second = 0, offsetHour = 0, offsetMinute = 0] = [4, 5, 6, 8, 9].map((group) =>
    Number(fields[group] ?? 0),
  );
  return hour <= 23 && minute <= 59 && second <= 59 && offsetHour <= 23 && offsetMinute <= 59;
}
