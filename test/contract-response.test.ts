// What POST /intelligence/v1/knowledge answers for a device pair (Intelligence Adapter Contract v1, sections 3 to 5):
// the echo with no operation member, kpVersion, the grounded entity, the profile, the linked resource tree (old boxes
// with their ports, SPE path devices, each service written once with supportedBy and carriedOn links, planned
// replacement boxes), the statuses reported in the body, the candidate limit and the freshness modes. Every test runs
// the real server over the in-memory Episteme of helpers.ts.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { upstream } from "../src/errors.ts";
import type { Thing } from "../src/types.ts";
import {
  allNodes,
  CONFIG_ID,
  currentValues,
  DATA_DATE,
  DATE_TIME,
  echoOf,
  idsOf,
  linksOf,
  nodeById,
  nodeCount,
  okBody,
  ofType,
  postResolve,
  type Profile,
  type Reply,
  type RequestOptions,
  type ResolveRequestBody,
  type ResolveResponseBody,
  type ResourceNode,
  resolveRequest,
  startAdapter,
  topLevel,
  treeProblems,
  undeclaredVocabulary,
  withRole,
} from "./contract-helpers.ts";
import {
  asr9010,
  asr9903,
  FakeApi,
  iface,
  IN_SERVICE,
  lpeSite,
  longIdSite,
  lpeWalk,
  mixedSite,
  PLANNED,
  spe,
  speSite,
  speWalk,
  svc,
  thing,
  unplacedSite,
} from "./helpers.ts";

const ASR = ["S1SO-E-701", "S1SO-E-702"];
const SPE = ["S3NR-SPE-201", "S3NR-SPE-202"];
const NOW = new Date("2026-12-01T00:00:00.000Z");
const TTL_MS = 120_000;

/** One request to a fresh adapter over `api`. */
async function resolveOn(api: FakeApi, boxes: readonly string[], options: RequestOptions = {}): Promise<Reply> {
  const s = await startAdapter({ api, now: () => NOW, cacheTtlMs: TTL_MS });
  try {
    return await postResolve(s.base, resolveRequest(boxes, options));
  } finally {
    await s.close();
  }
}

const sorted = (values: readonly string[]) => [...values].sort();
const portIds = (box: ResourceNode) => sorted((box.contains ?? []).map((p) => p.resourceId));

/** The SPE path device for an interface's device name; the name's case is the data's, not pinned here. */
function pathDevice(body: ResolveResponseBody, deviceName: string): ResourceNode {
  const found = withRole(body, "service-path").find((n) => n.resourceId.toLowerCase() === deviceName.toLowerCase());
  assert.ok(found, `no service-path device for ${deviceName}`);
  assert.equal(found.resourceType, "device");
  return found;
}

/** Asserts a port's link state and service count. */
function assertPort(port: ResourceNode | undefined, expected: { operationallyUp: number; administrativelyUp: number; serviceCount: number }) {
  assert.ok(port, "port present");
  assert.equal(port.resourceType, "port");
  const values = currentValues(port);
  assert.deepEqual(
    { operationallyUp: values.operationallyUp, administrativelyUp: values.administrativelyUp, serviceCount: values.serviceCount },
    expected,
    `metrics of ${port.resourceId}`,
  );
}

function assertLinkCounts(body: ResolveResponseBody, serviceId: string, total: number, up: number, fault: number) {
  const values = currentValues(nodeById(body, serviceId));
  assert.deepEqual(
    { linksTotal: values.linksTotal, linksUp: values.linksUp, linksFault: values.linksFault },
    { linksTotal: total, linksUp: up, linksFault: fault },
    `link counts of ${serviceId}`,
  );
}

/** Checks every metrics.current on every node: dated with the data date, and numbers only. */
function assertCurrentReadings(body: ResolveResponseBody) {
  for (const node of allNodes(body)) {
    const current = node.metrics?.current;
    if (!current) continue;
    assert.match(String(current.observedAt), DATE_TIME, `${node.resourceId} observedAt is an RFC 3339 date-time`);
    assert.ok(String(current.observedAt).startsWith(DATA_DATE), `${node.resourceId} observedAt is the data date`);
    for (const [name, value] of Object.entries(current.values ?? {})) {
      assert.equal(typeof value, "number", `${node.resourceId} metric ${name} is a number`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------

describe("ASR 9010 pair: an ok answer", () => {
  let reply: Reply;
  const request = resolveRequest(ASR, { requestId: "req-asr-7", correlationId: "corr-asr-7" });
  before(async () => {
    const { api } = lpeSite();
    const s = await startAdapter({ api, now: () => NOW, cacheTtlMs: TTL_MS });
    try {
      reply = await postResolve(s.base, request);
    } finally {
      await s.close();
    }
  });

  it("echoes the request identity exactly, then answers ok and complete", () => {
    const body = okBody(reply);
    assert.deepEqual(echoOf(body), echoOf(request));
    assert.equal(body.status, "ok");
    assert.equal(body.completeness, "complete");
  });

  it("carries kpVersion: the config id, the data date, a generation time and the cache TTL", () => {
    const { kpVersion } = okBody(reply);
    assert.ok(kpVersion, "kpVersion present");
    assert.equal(kpVersion.configId, CONFIG_ID);
    assert.equal(kpVersion.version, DATA_DATE);
    assert.match(String(kpVersion.generatedAt), DATE_TIME);
    assert.equal(kpVersion.validForSeconds, TTL_MS / 1000);
  });

  it("grounds the device-pair entity, both members resolved by id in request order", () => {
    const [entity, ...rest] = okBody(reply).entities ?? [];
    assert.ok(entity, "one entity result");
    assert.equal(rest.length, 0);
    assert.equal(entity.ref, "s1");
    assert.equal(entity.resolution, "resolved");
    assert.equal(entity.matchedBy, "id");
    assert.deepEqual(entity.members, [
      { id: "S1SO-E-701", resolution: "resolved" },
      { id: "S1SO-E-702", resolution: "resolved" },
    ]);
  });

  it("declares its vocabulary in the profile, with supportedBy and carriedOn as containment", () => {
    const profile: Profile | undefined = okBody(reply).knowledge?.profile;
    assert.ok(profile, "knowledge.profile present");
    const described = (text: unknown): boolean => typeof text === "string" && text.length > 0 && text.length <= 512;
    for (const type of ["device", "port", "service"]) {
      assert.ok(described(profile.resourceTypes?.[type]), `resource type ${type} with a description`);
    }
    for (const role of ["migration-source", "migration-target", "service-path"]) {
      assert.ok(described(profile.roles?.[role]), `role ${role} with a description`);
    }
    for (const type of ["supportedBy", "carriedOn"]) {
      const declared: { meaning?: unknown; description?: unknown } | undefined = profile.relationshipTypes?.[type];
      assert.ok(declared, `relationship type ${type}`);
      assert.equal(declared.meaning, "containment");
      assert.ok(described(declared.description), `relationship type ${type} with a description`);
    }
  });

  it("uses only resource types, roles and relationship types the profile declares", () => {
    assert.deepEqual(undeclaredVocabulary(okBody(reply)), []);
  });

  it("writes each old box as a migration-source device, with model and status attributes as text", () => {
    const body = okBody(reply);
    assert.deepEqual(idsOf(withRole(body, "migration-source")), ASR);
    for (const id of ASR) {
      const box = nodeById(body, id);
      assert.equal(box.resourceType, "device");
      assert.deepEqual(box.roles, ["migration-source"]);
      assert.equal(box.attributes?.model, "Cisco ASR-9010");
      assert.equal(box.attributes?.lifecycleStatus, "In-Service");
      assert.equal(box.attributes?.resourceStatus, "In-Service");
      for (const [name, value] of Object.entries(box.attributes ?? {})) assert.equal(typeof value, "string", `attribute ${name}`);
    }
  });

  it("nests each old box's own ports as <box>/<interface>, with link state and service count", () => {
    const body = okBody(reply);
    const b701 = nodeById(body, "S1SO-E-701");
    const b702 = nodeById(body, "S1SO-E-702");
    assert.deepEqual(portIds(b701), ["S1SO-E-701/TenGigE0/0/0/1", "S1SO-E-701/TenGigE0/0/0/2", "S1SO-E-701/TenGigE0/0/0/3"]);
    assert.deepEqual(portIds(b702), ["S1SO-E-702/TenGigE0/0/0/1", "S1SO-E-702/TenGigE0/0/0/2", "S1SO-E-702/TenGigE0/0/0/3"]);
    const port = (box: ResourceNode, n: number) => box.contains?.find((p) => p.resourceId === `${box.resourceId}/TenGigE0/0/0/${n}`);
    assertPort(port(b701, 1), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 1 });
    assertPort(port(b701, 2), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 1 });
    assertPort(port(b701, 3), { operationallyUp: 0, administrativelyUp: 0, serviceCount: 1 }); // admin Shutdown
    assertPort(port(b702, 1), { operationallyUp: 0, administrativelyUp: 1, serviceCount: 1 }); // faulted
    assertPort(port(b702, 2), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 1 });
    assertPort(port(b702, 3), { operationallyUp: 0, administrativelyUp: 1, serviceCount: 1 });
  });

  it("leaves out other devices' interfaces, ring-only services and SPE path devices", () => {
    const body = okBody(reply);
    const text = JSON.stringify(body.knowledge ?? {});
    assert.ok(!/s9zz/i.test(text), "an interface of another device is not this box's port");
    assert.ok(!text.includes("L-RING"), "a service the boxes do not support is left out");
    assert.deepEqual(withRole(body, "service-path"), [], "an ASR 9010 is judged on its own ports only");
  });

  it("writes each service once, at the top level, linked to the boxes that support it and the ports that carry it", () => {
    const body = okBody(reply);
    const services = ofType(body, "service");
    assert.deepEqual(idsOf(services), ["L-1", "L-2", "L-3", "L-M"]);
    for (const service of services) {
      assert.ok(topLevel(body).includes(service), `${service.resourceId} is a top-level node`);
      const types = new Set((service.relationships ?? []).map((r) => r.type));
      assert.deepEqual([...types].filter((t) => t !== "supportedBy" && t !== "carriedOn"), []);
      const keys = (service.relationships ?? []).map((r) => `${r.type} ${r.resourceId}`);
      assert.equal(new Set(keys).size, keys.length, `${service.resourceId} has no repeated link`);
    }
    const expected: Record<string, { supportedBy: string[]; carriedOn: string[] }> = {
      "L-M": { supportedBy: ["S1SO-E-701", "S1SO-E-702"], carriedOn: ["S1SO-E-701/TenGigE0/0/0/1", "S1SO-E-702/TenGigE0/0/0/1"] },
      "L-1": { supportedBy: ["S1SO-E-701"], carriedOn: ["S1SO-E-701/TenGigE0/0/0/2", "S1SO-E-701/TenGigE0/0/0/3"] },
      "L-2": { supportedBy: ["S1SO-E-701"], carriedOn: [] },
      "L-3": { supportedBy: ["S1SO-E-702"], carriedOn: ["S1SO-E-702/TenGigE0/0/0/2", "S1SO-E-702/TenGigE0/0/0/3"] },
    };
    for (const [id, links] of Object.entries(expected)) {
      const service = nodeById(body, id);
      assert.deepEqual(linksOf(service, "supportedBy"), links.supportedBy, `${id} supportedBy`);
      assert.deepEqual(linksOf(service, "carriedOn"), links.carriedOn, `${id} carriedOn`);
    }
  });

  it("gives each service its link counts, one link per port that carries it", () => {
    const body = okBody(reply);
    assertLinkCounts(body, "L-M", 2, 1, 1); // up on 701, faulted on 702
    assertLinkCounts(body, "L-1", 2, 1, 0); // the shut-down port is not a fault
    assertLinkCounts(body, "L-2", 0, 0, 0);
    assertLinkCounts(body, "L-3", 2, 1, 1);
    for (const service of ofType(body, "service")) {
      assert.equal(currentValues(service).linksTotal, linksOf(service, "carriedOn").length, `${service.resourceId}`);
    }
  });

  it("lists the planned ASR 9903s as migration-target devices with their service counts", () => {
    const body = okBody(reply);
    const targets = withRole(body, "migration-target");
    assert.deepEqual(idsOf(targets), ["S1SO-E-751", "S1SO-E-752", "S1SO-E-753"], "not the live 761, not another 9010");
    const counts = Object.fromEntries(targets.map((n) => [n.resourceId, currentValues(n).serviceCount]));
    assert.deepEqual(counts, { "S1SO-E-751": 0, "S1SO-E-752": 0, "S1SO-E-753": 1 });
    for (const target of targets) {
      assert.equal(target.resourceType, "device");
      assert.deepEqual(target.roles, ["migration-target"]);
    }
  });

  it("dates every current reading with the data date, as an RFC 3339 date-time", () => {
    assertCurrentReadings(okBody(reply));
  });

  it("keeps the tree whole: every node once, every containment link resolved, no cycles", () => {
    assert.deepEqual(treeProblems(okBody(reply)), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("SPE pair: an ok answer", () => {
  let reply: Reply;
  const request = resolveRequest(SPE, { requestId: "req-spe-3", correlationId: "corr-spe-3" });
  before(async () => {
    const { api } = speSite();
    const s = await startAdapter({ api, now: () => NOW, cacheTtlMs: TTL_MS });
    try {
      reply = await postResolve(s.base, request);
    } finally {
      await s.close();
    }
  });

  it("echoes the request identity, answers ok and complete, and grounds both members", () => {
    const body = okBody(reply);
    assert.deepEqual(echoOf(body), echoOf(request));
    assert.equal(body.status, "ok");
    assert.equal(body.completeness, "complete");
    assert.deepEqual(body.entities?.[0]?.members, [
      { id: "S3NR-SPE-201", resolution: "resolved" },
      { id: "S3NR-SPE-202", resolution: "resolved" },
    ]);
    assert.equal(body.kpVersion?.version, DATA_DATE);
  });

  it("writes each old SPE as a migration-source device with its attributes; an SPE has no ports of its own", () => {
    const body = okBody(reply);
    assert.deepEqual(idsOf(withRole(body, "migration-source")), SPE);
    for (const id of SPE) {
      const box = nodeById(body, id);
      assert.equal(box.resourceType, "device");
      assert.deepEqual(box.roles, ["migration-source"]);
      assert.equal(box.attributes?.model, "Cisco NCS-55A2-MOD-S");
      assert.equal(box.attributes?.lifecycleStatus, "In-Service");
      assert.equal(box.attributes?.resourceStatus, "In-Service");
      assert.deepEqual(box.contains ?? [], []);
    }
  });

  it("writes the services' path devices as service-path devices with their ports nested", () => {
    const body = okBody(reply);
    assert.deepEqual(sorted(withRole(body, "service-path").map((n) => n.resourceId.toLowerCase())), ["s3nr-e-701", "s3nr-e-702"]);
    const e701 = pathDevice(body, "s3nr-e-701");
    const e702 = pathDevice(body, "s3nr-e-702");
    assert.deepEqual(portIds(e701), [1, 2, 3, 4, 5, 6].map((n) => `${e701.resourceId}/TenGigE0/0/0/${n}`));
    assert.deepEqual(portIds(e702), [3, 6].map((n) => `${e702.resourceId}/TenGigE0/0/0/${n}`));
    const port = (box: ResourceNode, n: number) => box.contains?.find((p) => p.resourceId === `${box.resourceId}/TenGigE0/0/0/${n}`);
    assertPort(port(e701, 1), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 1 }); // SVC-M, seen from both SPEs
    assertPort(port(e701, 4), { operationallyUp: 0, administrativelyUp: 0, serviceCount: 1 }); // admin Shutdown
    assertPort(port(e701, 5), { operationallyUp: 0, administrativelyUp: 1, serviceCount: 1 }); // faulted
    assertPort(port(e702, 6), { operationallyUp: 0, administrativelyUp: 1, serviceCount: 1 });
  });

  it("writes each service once, supportedBy the old SPEs that support it and carriedOn every port on its path", () => {
    const body = okBody(reply);
    assert.deepEqual(idsOf(ofType(body, "service")), ["SVC-1", "SVC-2", "SVC-3", "SVC-4", "SVC-5", "SVC-6", "SVC-M"]);
    const e701 = pathDevice(body, "s3nr-e-701").resourceId;
    const e702 = pathDevice(body, "s3nr-e-702").resourceId;
    const p = (device: string, n: number) => `${device}/TenGigE0/0/0/${n}`;
    const expected: Record<string, { supportedBy: string[]; carriedOn: string[] }> = {
      "SVC-M": { supportedBy: SPE, carriedOn: [p(e701, 1)] },
      "SVC-1": { supportedBy: ["S3NR-SPE-201"], carriedOn: [p(e701, 2)] },
      "SVC-2": { supportedBy: ["S3NR-SPE-202"], carriedOn: sorted([p(e701, 3), p(e702, 3)]) },
      "SVC-3": { supportedBy: ["S3NR-SPE-201"], carriedOn: [p(e701, 4)] },
      "SVC-4": { supportedBy: ["S3NR-SPE-201"], carriedOn: [p(e701, 5)] },
      "SVC-5": { supportedBy: ["S3NR-SPE-202"], carriedOn: sorted([p(e701, 6), p(e702, 6)]) },
      "SVC-6": { supportedBy: ["S3NR-SPE-202"], carriedOn: [] },
    };
    for (const [id, links] of Object.entries(expected)) {
      const service = nodeById(body, id);
      assert.ok(topLevel(body).includes(service), `${id} is a top-level node`);
      assert.deepEqual(linksOf(service, "supportedBy"), links.supportedBy, `${id} supportedBy`);
      assert.deepEqual(linksOf(service, "carriedOn"), links.carriedOn, `${id} carriedOn`);
    }
  });

  it("gives each service its link counts over every port on its path", () => {
    const body = okBody(reply);
    assertLinkCounts(body, "SVC-M", 1, 1, 0); // the same interface seen from both SPEs counts once
    assertLinkCounts(body, "SVC-1", 1, 1, 0);
    assertLinkCounts(body, "SVC-2", 2, 2, 0);
    assertLinkCounts(body, "SVC-3", 1, 0, 0);
    assertLinkCounts(body, "SVC-4", 1, 0, 1);
    assertLinkCounts(body, "SVC-5", 2, 1, 1);
    assertLinkCounts(body, "SVC-6", 0, 0, 0);
  });

  it("lists the planned SPEs as migration targets, never an in-service SPE or a planned non-SPE", () => {
    const body = okBody(reply);
    const targets = withRole(body, "migration-target");
    assert.deepEqual(idsOf(targets), ["S3NR-SPE-206", "S3NR-SPE-207", "S3NR-SPE-208"]);
    const counts = Object.fromEntries(targets.map((n) => [n.resourceId, currentValues(n).serviceCount]));
    assert.deepEqual(counts, { "S3NR-SPE-206": 0, "S3NR-SPE-207": 0, "S3NR-SPE-208": 1 });
    const ids = allNodes(body).map((n) => n.resourceId);
    assert.ok(!ids.includes("S3NR-SPE-203") && !ids.includes("S3NR-AST-310"));
  });

  it("uses only declared vocabulary, dates every reading, and keeps the tree whole", () => {
    const body = okBody(reply);
    assert.deepEqual(undeclaredVocabulary(body), []);
    assertCurrentReadings(body);
    assert.deepEqual(treeProblems(body), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("other pairs", () => {
  it("answers a mixed pair (one SPE, one ASR 9010) with replacements of both kinds", async () => {
    const body = okBody(await resolveOn(mixedSite({ plannedSpe: true }).api, ["S1MX-SPE-201", "S1MX-E-701"]));
    assert.equal(body.status, "ok");
    assert.deepEqual(idsOf(withRole(body, "migration-source")), ["S1MX-E-701", "S1MX-SPE-201"]);
    assert.deepEqual(idsOf(withRole(body, "migration-target")), ["S1MX-E-755", "S1MX-E-756", "S1MX-SPE-206"]);
    assert.deepEqual(idsOf(ofType(body, "service")), ["MX-LPE-SVC", "MX-SPE-SVC"]);
    assert.deepEqual(treeProblems(body), []);
  });

  it("matches an SPE path device to an old box whatever the letter case: its ports nest in that box, with no service-path twin", async () => {
    // Episteme names the old ASR 9010 S1MX-E-701 on its device record and s1mx-e-701 on its interface records.
    const body = okBody(await resolveOn(mixedSite({ plannedSpe: true }).api, ["S1MX-SPE-201", "S1MX-E-701"]));
    const sameBox = ofType(body, "device").filter((n) => n.resourceId.toLowerCase() === "s1mx-e-701");
    assert.deepEqual(
      sameBox.map((n) => ({ resourceId: n.resourceId, roles: n.roles })),
      [{ resourceId: "S1MX-E-701", roles: ["migration-source"] }],
      "exactly one device named s1mx-e-701 in any case: the old box, with its member id as requested",
    );
    assert.deepEqual(
      withRole(body, "service-path").filter((n) => n.resourceId.toLowerCase() === "s1mx-e-701").map((n) => n.resourceId),
      [],
      "no service-path device for the old box",
    );
    assert.deepEqual(
      portIds(nodeById(body, "S1MX-E-701")),
      ["S1MX-E-701/TenGigE0/0/0/1", "S1MX-E-701/TenGigE0/0/0/2"],
      "the SPE service's port and the box's own port both nest in the old box",
    );
    assertPort(nodeById(body, "S1MX-E-701/TenGigE0/0/0/1"), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 1 });
    assert.deepEqual(linksOf(nodeById(body, "MX-SPE-SVC"), "carriedOn"), ["S1MX-E-701/TenGigE0/0/0/1"], "MX-SPE-SVC carriedOn");
    assert.deepEqual(linksOf(nodeById(body, "MX-LPE-SVC"), "carriedOn"), ["S1MX-E-701/TenGigE0/0/0/2"], "MX-LPE-SVC carriedOn");
    assert.deepEqual(treeProblems(body), []);
  });

  it("writes a port the SPE's path shares with the old ASR 9010 once, in that box; other path devices keep the data's name", async () => {
    const api = new FakeApi();
    const s201 = spe("sha256:4201", "S1MX-SPE-201", IN_SERVICE);
    const l701 = asr9010("sha256:4701", "S1MX-E-701", IN_SERVICE);
    const node = thing("sha256:0c41", "NodeCode", "S1MX");
    for (const d of [s201, l701]) api.addDevice(d);
    api.link(s201, "NodeCode", [node]);
    api.link(l701, "NodeCode", [node]);
    api.link(node, "Device", [s201, l701]);
    const onSpe = svc("sha256:5401", "MX-SPE-SVC");
    const onAsr = svc("sha256:5402", "MX-LPE-SVC");
    const shared = iface("sha256:9401", "s1mx-e-701", "TenGigE0/0/0/1", "Up", "Up"); // the old ASR's own port, on the SPE's path too
    const far = iface("sha256:9402", "s1mx-e-702", "TenGigE0/0/0/5", "Up", "Up"); // a path device that is not an old box
    api.link(s201, "Service", [onSpe]);
    api.setWalk(s201, "PhysicalInterface", 2, speWalk(s201, [[onSpe, [shared, far]]]));
    api.setWalk(l701, "Service", 2, lpeWalk(l701, [[onAsr, [shared]]]));

    const body = okBody(await resolveOn(api, ["S1MX-SPE-201", "S1MX-E-701"]));
    assert.deepEqual(idsOf(withRole(body, "service-path")), ["s1mx-e-702"], "only the device that is no old box is a service-path device, named as the data names it");
    assert.deepEqual(portIds(nodeById(body, "s1mx-e-702")), ["s1mx-e-702/TenGigE0/0/0/5"], "the path device's port");
    assert.deepEqual(portIds(nodeById(body, "S1MX-E-701")), ["S1MX-E-701/TenGigE0/0/0/1"], "the shared port nests in the old box once");
    assertPort(nodeById(body, "S1MX-E-701/TenGigE0/0/0/1"), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 2 });
    assert.deepEqual(
      linksOf(nodeById(body, "MX-SPE-SVC"), "carriedOn"),
      ["S1MX-E-701/TenGigE0/0/0/1", "s1mx-e-702/TenGigE0/0/0/5"],
      "MX-SPE-SVC carriedOn",
    );
    assert.deepEqual(linksOf(nodeById(body, "MX-LPE-SVC"), "carriedOn"), ["S1MX-E-701/TenGigE0/0/0/1"], "MX-LPE-SVC carriedOn");
    assert.deepEqual(treeProblems(body), []);
  });

  it("writes a port that carries two services once, with serviceCount 2, and both services carried on it", async () => {
    const api = new FakeApi();
    const a = asr9010("sha256:3701", "S1SH-E-701", IN_SERVICE);
    const b = asr9010("sha256:3702", "S1SH-E-702", IN_SERVICE);
    const g = asr9903("sha256:3751", "S1SH-E-751", PLANNED);
    const node = thing("sha256:0c31", "NodeCode", "S1SH");
    for (const d of [a, b, g]) api.addDevice(d);
    api.link(a, "NodeCode", [node]);
    api.link(b, "NodeCode", [node]);
    api.link(node, "Device", [a, b, g]);
    const s1 = svc("sha256:5301", "SH-1");
    const s2 = svc("sha256:5302", "SH-2");
    const shared = iface("sha256:9301", "s1sh-e-701", "TenGigE0/0/0/1", "Up", "Up");
    api.setWalk(a, "Service", 2, lpeWalk(a, [[s1, [shared]], [s2, [shared]]]));
    api.setWalk(b, "Service", 2, lpeWalk(b, [[s2, []]]));

    const body = okBody(await resolveOn(api, ["S1SH-E-701", "S1SH-E-702"]));
    assert.deepEqual(portIds(nodeById(body, "S1SH-E-701")), ["S1SH-E-701/TenGigE0/0/0/1"]);
    assertPort(nodeById(body, "S1SH-E-701/TenGigE0/0/0/1"), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 2 });
    assert.deepEqual(linksOf(nodeById(body, "SH-1"), "carriedOn"), ["S1SH-E-701/TenGigE0/0/0/1"]);
    assert.deepEqual(linksOf(nodeById(body, "SH-2"), "carriedOn"), ["S1SH-E-701/TenGigE0/0/0/1"]);
    assert.deepEqual(linksOf(nodeById(body, "SH-2"), "supportedBy"), ["S1SH-E-701", "S1SH-E-702"]);
    assert.deepEqual(treeProblems(body), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("statuses in the body (HTTP 200, contract section 5)", () => {
  const issueCodes = (body: ResolveResponseBody) => (body.issues ?? []).map((i) => i.code);

  it("a box that is not in Episteme: not-found, with that member not-found", async () => {
    const request = resolveRequest(["S3NR-SPE-201", "S3NR-SPE-299"], { requestId: "req-nf" });
    const s = await startAdapter({ api: speSite().api, now: () => NOW });
    try {
      const body = okBody(await postResolve(s.base, request));
      assert.deepEqual(echoOf(body), echoOf(request));
      assert.equal(body.status, "not-found");
      const member = body.entities?.[0]?.members?.find((m) => m.id === "S3NR-SPE-299");
      assert.equal(member?.resolution, "not-found");
    } finally {
      await s.close();
    }
  });

  for (const [what, error, prefix] of [
    ["unreachable", upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."), ""],
    ["timing out", upstream("UPSTREAM_TIMEOUT", "Episteme did not answer within 30000 ms.", 504), ""],
    ["failing part-way through", upstream("UPSTREAM_ERROR", "Episteme answered HTTP 500."), "walk:"],
  ] as const) {
    it(`Episteme ${what}: unavailable, with the identity still echoed`, async () => {
      const { api } = speSite();
      api.failWith(error, prefix);
      const request = resolveRequest(SPE, { requestId: `req-down-${what}` });
      const s = await startAdapter({ api, now: () => NOW });
      try {
        const body = okBody(await postResolve(s.base, request));
        assert.deepEqual(echoOf(body), echoOf(request));
        assert.equal(body.status, "unavailable");
      } finally {
        await s.close();
      }
    });
  }

  it("boxes at different sites: needs-enrichment with the issue different-sites", async () => {
    const { api } = speSite();
    const far = spe("sha256:f201", "S5SA-SPE-201", IN_SERVICE);
    api.addDevice(far);
    api.link(far, "NodeCode", [thing("sha256:0c02", "NodeCode", "S5SA")]);
    const body = okBody(await resolveOn(api, ["S3NR-SPE-201", "S5SA-SPE-201"]));
    assert.equal(body.status, "needs-enrichment");
    assert.ok(issueCodes(body).includes("different-sites"), `issues: ${JSON.stringify(body.issues)}`);
  });

  it("a box with no node code: needs-enrichment with the issue no-site", async () => {
    const { api } = speSite();
    api.addDevice(spe("sha256:0f01", "S3NR-SPE-250", IN_SERVICE));
    const body = okBody(await resolveOn(api, ["S3NR-SPE-201", "S3NR-SPE-250"]));
    assert.equal(body.status, "needs-enrichment");
    assert.ok(issueCodes(body).includes("no-site"), `issues: ${JSON.stringify(body.issues)}`);
  });

  it("a box that is neither an SPE nor an ASR 9010: needs-enrichment with the issue unsupported-box-kind", async () => {
    const { api, ast, node } = speSite();
    api.link(ast, "NodeCode", [node]); // same site, so the kind is the only problem
    const body = okBody(await resolveOn(api, ["S3NR-SPE-201", "S3NR-AST-310"]));
    assert.equal(body.status, "needs-enrichment");
    assert.ok(issueCodes(body).includes("unsupported-box-kind"), `issues: ${JSON.stringify(body.issues)}`);
  });

  it("an ASR 9903 as an old box (it is the refresh target): needs-enrichment with unsupported-box-kind", async () => {
    const { api, g751, node } = lpeSite();
    api.link(g751, "NodeCode", [node]);
    const body = okBody(await resolveOn(api, ["S1SO-E-701", "S1SO-E-751"]));
    assert.equal(body.status, "needs-enrichment");
    assert.ok(issueCodes(body).includes("unsupported-box-kind"), `issues: ${JSON.stringify(body.issues)}`);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("contract section 3, Call: no answer carries an operation member, whatever its status", () => {
  const issueCodes = (body: ResolveResponseBody) => (body.issues ?? []).map((i) => i.code);

  /** The echo is the identity only: no operation member, and every identity field as the request sent it. */
  function assertNoOperation(body: ResolveResponseBody, request: ResolveRequestBody, label: string): void {
    assert.equal(Object.hasOwn(body, "operation"), false, `${label}: the answer has no operation member`);
    assert.deepEqual(echoOf(body), echoOf(request), `${label}: the identity is echoed`);
  }

  it("ok: no operation member", async () => {
    const request = resolveRequest(ASR, { requestId: "req-noop-ok" });
    const body = okBody(await resolveOn(lpeSite().api, ASR, { requestId: "req-noop-ok" }));
    assert.equal(body.status, "ok");
    assertNoOperation(body, request, "ok");
  });

  it("ok from the result cache (X-Cache: HIT): no operation member", async () => {
    const s = await startAdapter({ api: speSite().api, now: () => NOW, cacheTtlMs: TTL_MS });
    try {
      await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-noop-c1" }));
      const request = resolveRequest(SPE, { mode: "cached-ok", requestId: "req-noop-c2" });
      const reply = await postResolve(s.base, request);
      assert.equal(reply.headers["x-cache"], "HIT", "the second answer comes from the cache");
      const body = okBody(reply);
      assert.equal(body.status, "ok");
      assertNoOperation(body, request, "cached ok");
    } finally {
      await s.close();
    }
  });

  it("partial (truncated by maxCandidates): no operation member", async () => {
    const request = resolveRequest(ASR, { requestId: "req-noop-partial", maxCandidates: 1 });
    const body = okBody(await resolveOn(lpeSite().api, ASR, { requestId: "req-noop-partial", maxCandidates: 1 }));
    assert.equal(body.status, "partial");
    assertNoOperation(body, request, "partial");
  });

  it("not-found: no operation member", async () => {
    const boxes = ["S3NR-SPE-201", "S3NR-SPE-299"];
    const request = resolveRequest(boxes, { requestId: "req-noop-nf" });
    const body = okBody(await resolveOn(speSite().api, boxes, { requestId: "req-noop-nf" }));
    assert.equal(body.status, "not-found");
    assertNoOperation(body, request, "not-found");
  });

  it("needs-enrichment (different sites): no operation member", async () => {
    const { api } = speSite();
    const far = spe("sha256:f201", "S5SA-SPE-201", IN_SERVICE);
    api.addDevice(far);
    api.link(far, "NodeCode", [thing("sha256:0c02", "NodeCode", "S5SA")]);
    const boxes = ["S3NR-SPE-201", "S5SA-SPE-201"];
    const request = resolveRequest(boxes, { requestId: "req-noop-ne" });
    const body = okBody(await resolveOn(api, boxes, { requestId: "req-noop-ne" }));
    assert.equal(body.status, "needs-enrichment");
    assertNoOperation(body, request, "needs-enrichment");
  });

  it("unavailable (kp-unavailable): no operation member", async () => {
    const { api } = speSite();
    api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const request = resolveRequest(SPE, { requestId: "req-noop-down" });
    const body = okBody(await resolveOn(api, SPE, { requestId: "req-noop-down" }));
    assert.equal(body.status, "unavailable");
    assert.ok(issueCodes(body).includes("kp-unavailable"), `issues: ${JSON.stringify(body.issues)}`);
    assertNoOperation(body, request, "kp-unavailable");
  });

  it("unavailable (response-too-large, the fixed answer): no operation member", async () => {
    const request = resolveRequest(SPE, { requestId: "req-noop-big" });
    const s = await startAdapter({ api: speSite().api, now: () => NOW, maxResponseBytes: 1_000 });
    try {
      const body = okBody(await postResolve(s.base, request));
      assert.equal(body.status, "unavailable");
      assert.ok(issueCodes(body).includes("response-too-large"), `issues: ${JSON.stringify(body.issues)}`);
      assertNoOperation(body, request, "response-too-large");
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("limits.maxCandidates counts every node", () => {
  const truncatedWarning = (body: ResolveResponseBody) =>
    (body.issues ?? []).some((i) => i.code === "truncated" && i.severity === "warning");

  it("orders the top-level nodes: old boxes in request order, then services, then planned boxes", async () => {
    const body = okBody(await resolveOn(lpeSite().api, ASR));
    const rank = (n: ResourceNode) =>
      n.roles?.includes("migration-source") ? 0 : n.resourceType === "service" ? 1 : n.roles?.includes("migration-target") ? 2 : -1;
    const ranks = topLevel(body).map(rank).filter((r) => r >= 0);
    assert.deepEqual(ranks, [...ranks].sort((x, y) => x - y));
    assert.deepEqual(topLevel(body).slice(0, 2).map((n) => n.resourceId), ASR);
  });

  it("an answer exactly at the limit is ok and complete", async () => {
    const full = okBody(await resolveOn(lpeSite().api, ASR));
    const n = nodeCount(full);
    assert.ok(n > 0, "the full answer has nodes");
    const body = okBody(await resolveOn(lpeSite().api, ASR, { maxCandidates: n }));
    assert.equal(body.status, "ok");
    assert.equal(body.completeness, "complete");
    assert.equal(nodeCount(body), n);
    assert.ok(!truncatedWarning(body));
  });

  it("one node over the limit: partial, a truncated warning, and the planned boxes are cut first", async () => {
    const full = okBody(await resolveOn(lpeSite().api, ASR));
    const n = nodeCount(full);
    assert.ok(n > 0, "the full answer has nodes");
    const body = okBody(await resolveOn(lpeSite().api, ASR, { maxCandidates: n - 1 }));
    assert.equal(body.status, "partial");
    assert.equal(body.completeness, "partial");
    assert.ok(truncatedWarning(body), `issues: ${JSON.stringify(body.issues)}`);
    assert.ok(nodeCount(body) <= n - 1);
    for (const id of ASR) assert.deepEqual(nodeById(body, id), nodeById(full, id), `${id} is kept whole, with its ports`);
    assert.deepEqual(idsOf(ofType(body, "service")), idsOf(ofType(full, "service")), "every service is kept");
    assert.ok(withRole(body, "migration-target").length < withRole(full, "migration-target").length);
    assert.deepEqual(treeProblems(body), []);
  });

  for (const [site, make, boxes] of [
    ["ASR 9010", () => lpeSite().api, ASR],
    ["SPE", () => speSite().api, SPE],
  ] as const) {
    it(`${site} pair under small limits: partial, never more nodes than the limit, and the tree stays whole`, async () => {
      for (const limit of [1, 2, 3, 5]) {
        const body = okBody(await resolveOn(make(), boxes, { maxCandidates: limit }));
        assert.equal(body.status, "partial", `limit ${limit}`);
        assert.equal(body.completeness, "partial", `limit ${limit}`);
        assert.ok(truncatedWarning(body), `limit ${limit}: a truncated warning`);
        assert.ok(nodeCount(body) <= limit, `limit ${limit}: ${nodeCount(body)} nodes`);
        assert.deepEqual(treeProblems(body), [], `limit ${limit}`);
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------

describe("CR-004: the decoded size cap (maxResponseBytes; II MS counts bytes after decoding, contract section 8)", () => {
  const MIB = 1_048_576;
  /** The default cap: 4 MiB, the II MS default (contract section 8). */
  const DEFAULT_CAP = 4_194_304;
  const NO_PRESSURE = 67_108_864;
  const truncatedWarning = (body: ResolveResponseBody) =>
    (body.issues ?? []).some((i) => i.code === "truncated" && i.severity === "warning");
  const decodedBytes = (reply: Reply) => Buffer.byteLength(reply.text);

  async function sized(api: FakeApi, boxes: readonly string[], maxResponseBytes: number | undefined, acceptGzip: boolean) {
    const s = await startAdapter({ api, now: () => NOW, cacheTtlMs: TTL_MS, maxResponseBytes });
    try {
      return await postResolve(s.base, resolveRequest(boxes, { requestId: "req-size", maxCandidates: 1_000_000 }), { acceptGzip });
    } finally {
      await s.close();
    }
  }

  function assertEncoding(reply: Reply, gzip: boolean) {
    assert.equal(reply.headers["content-encoding"], gzip ? "gzip" : undefined, gzip ? "the body is gzip-compressed" : "the body is plain");
  }

  for (const gzip of [false, true]) {
    const how = gzip ? "gzip" : "plain";

    it(`${how}: an answer exactly at the cap is ok and complete`, async () => {
      const full = await sized(lpeSite().api, ASR, undefined, gzip);
      const size = decodedBytes(full);
      const reply = await sized(lpeSite().api, ASR, size, gzip);
      assertEncoding(reply, gzip);
      const body = okBody(reply);
      assert.equal(body.status, "ok");
      assert.equal(body.completeness, "complete");
      assert.ok(!truncatedWarning(body), `issues: ${JSON.stringify(body.issues)}`);
      assert.equal(decodedBytes(reply), size, "the same answer as with no cap");
    });

    it(`${how}: an answer over the cap is partial with a truncated warning, within the cap, whole nodes kept, the tree whole`, async () => {
      const fullReply = await sized(lpeSite().api, ASR, undefined, gzip);
      const full = okBody(fullReply);
      const size = decodedBytes(fullReply);
      for (const cap of [size - 1, size - 1500]) {
        const reply = await sized(lpeSite().api, ASR, cap, gzip);
        assertEncoding(reply, gzip);
        const body = okBody(reply);
        assert.equal(body.status, "partial", `cap ${cap} (full answer ${size} bytes): status`);
        assert.equal(body.completeness, "partial", `cap ${cap}: completeness`);
        assert.ok(truncatedWarning(body), `cap ${cap}: a truncated warning; issues: ${JSON.stringify(body.issues)}`);
        assert.ok(decodedBytes(reply) <= cap, `cap ${cap}: the decoded body is ${decodedBytes(reply)} bytes`);
        const kept = topLevel(body).map((n) => n.resourceId);
        assert.deepEqual(kept, topLevel(full).slice(0, kept.length).map((n) => n.resourceId), `cap ${cap}: whole top-level nodes kept in answer order`);
        for (const node of topLevel(body)) assert.deepEqual(node, nodeById(full, node.resourceId), `cap ${cap}: ${node.resourceId} is kept whole`);
        assert.deepEqual(treeProblems(body), [], `cap ${cap}: every containment link resolves`);
      }
    });
  }

  it("one byte over the cap: the old boxes and every service are kept; planned boxes are cut first", async () => {
    const fullReply = await sized(lpeSite().api, ASR, undefined, false);
    const full = okBody(fullReply);
    const body = okBody(await sized(lpeSite().api, ASR, decodedBytes(fullReply) - 1, false));
    assert.equal(body.status, "partial", `one byte over the cap (${decodedBytes(fullReply) - 1}): status`);
    for (const id of ASR) assert.deepEqual(nodeById(body, id), nodeById(full, id), `${id} is kept whole, with its ports`);
    assert.deepEqual(idsOf(ofType(body, "service")), idsOf(ofType(full, "service")), "every service is kept");
    assert.ok(withRole(body, "migration-target").length < withRole(full, "migration-target").length, "a planned box is cut");
  });

  /** An ASR 9010 pair at site S1BG whose `count` services each carry a long service type and one interface. */
  function bigSite(count: number): FakeApi {
    const api = new FakeApi();
    const a = asr9010("sha256:6701", "S1BG-E-701", IN_SERVICE);
    const b = asr9010("sha256:6702", "S1BG-E-702", IN_SERVICE);
    const g = asr9903("sha256:6751", "S1BG-E-751", PLANNED);
    const node = thing("sha256:0c61", "NodeCode", "S1BG");
    for (const d of [a, b, g]) api.addDevice(d);
    api.link(a, "NodeCode", [node]);
    api.link(b, "NodeCode", [node]);
    api.link(node, "Device", [a, b, g]);
    const long = "Ethernet virtual connection ".repeat(18); // a long service type, within the 512-character attribute limit
    const own: Array<[Thing, Thing[]]> = [];
    for (let i = 0; i < count; i++) {
      const n = String(i).padStart(5, "0");
      const hex = i.toString(16).padStart(8, "0");
      own.push([svc(`sha256:7${hex}`, `BIG-SVC-${n}`, { typeDescription: long }), [iface(`sha256:8${hex}`, "s1bg-e-701", `TenGigE0/0/${n}`, "Up", "Up")]]);
    }
    api.setWalk(a, "Service", 2, lpeWalk(a, own));
    api.setWalk(b, "Service", 2, lpeWalk(b, []));
    return api;
  }
  const BIG = ["S1BG-E-701", "S1BG-E-702"];

  it("with no cap set the default is 4 MiB: a pair whose full answer is bigger is partial and within 4,194,304 bytes", async () => {
    // 5,000 services: the full answer is about 5.1 MiB, over the 4 MiB default and under the largest allowed cap
    const full = await sized(bigSite(5_000), BIG, NO_PRESSURE, true);
    assert.ok(decodedBytes(full) > DEFAULT_CAP, `the pair must be bigger than the default: its full answer is ${decodedBytes(full)} bytes`);
    assert.equal(okBody(full).status, "ok", "with a 64 MiB cap the whole answer is sent");

    const reply = await sized(bigSite(5_000), BIG, undefined, true);
    const body = okBody(reply);
    assert.ok(decodedBytes(reply) <= DEFAULT_CAP, `the decoded body is ${decodedBytes(reply)} bytes, over the 4 MiB default cap`);
    assert.ok(decodedBytes(reply) > 3 * MIB, `the decoded body is ${decodedBytes(reply)} bytes: the default is no longer 1 MiB, so the cut answer keeps well over 3 MiB`);
    assert.equal(body.status, "partial");
    assert.equal(body.completeness, "partial");
    assert.ok(truncatedWarning(body), `issues: ${JSON.stringify(body.issues)}`);
    assert.deepEqual(treeProblems(body), []);
  });

  it("with no cap set an answer over 1 MiB and within 4 MiB (the 1.33 MiB of S3LO, the 1.22 MiB of S3OA) is ok and complete, not cut", async () => {
    // 1,300 services: the full answer is about 1.33 MiB
    const full = await sized(bigSite(1_300), BIG, NO_PRESSURE, true);
    assert.ok(decodedBytes(full) > MIB, `the pair must be bigger than 1 MiB: its full answer is ${decodedBytes(full)} bytes`);
    assert.ok(decodedBytes(full) <= DEFAULT_CAP, `the pair must be within 4 MiB: its full answer is ${decodedBytes(full)} bytes`);

    const reply = await sized(bigSite(1_300), BIG, undefined, true);
    const body = okBody(reply);
    assert.equal(body.status, "ok", `status (the answer is ${decodedBytes(reply)} bytes); issues: ${JSON.stringify(body.issues)}`);
    assert.equal(body.completeness, "complete");
    assert.ok(!truncatedWarning(body), `issues: ${JSON.stringify(body.issues)}`);
    assert.equal(decodedBytes(reply), decodedBytes(full), "the same answer as with the largest allowed cap");
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("CR-004 (rest): long upstream names never push the answer over the cap; the issue list is bounded too", () => {
  /** Pinned: an issue's `id` is at most 256 characters, the request's own limit on an id. */
  const ISSUE_ID_MAX = 256;
  /** Pinned: an issue's `message` is at most 512 characters. */
  const ISSUE_MESSAGE_MAX = 512;
  /** Pinned: the one fixed issue of an answer that cannot fit the cap is short. */
  const FIXED_MESSAGE_MAX = 256;
  /** Pinned: at most 20 named unplaced-links warnings plus one summary (CR-005)... */
  const UNPLACED_ISSUES_MAX = 21;
  /** ...at most 20 named id-too-long warnings plus one summary, bounded the same way (round 4, item 4)... */
  const ID_TOO_LONG_ISSUES_MAX = 21;
  /** ...plus the truncated and unsupported-knowledge warnings. */
  const ISSUES_MAX = UNPLACED_ISSUES_MAX + ID_TOO_LONG_ISSUES_MAX + 2;
  const NO_PRESSURE = 67_108_864;
  const BOXES = ["S1LN-E-701", "S1LN-E-702"];
  const SERVICES = 25;
  const decodedBytes = (reply: Reply) => Buffer.byteLength(reply.text);
  const short = (value: unknown) => JSON.stringify(value)?.slice(0, 400);

  /** An ASR 9010 pair with SERVICES services whose names are `nameLength` characters, each with an unplaceable link. */
  function longNameSite(nameLength: number): FakeApi {
    const api = new FakeApi();
    const a = asr9010("sha256:b701", "S1LN-E-701", IN_SERVICE);
    const b = asr9010("sha256:b702", "S1LN-E-702", IN_SERVICE);
    const g = asr9903("sha256:b751", "S1LN-E-751", PLANNED);
    const node = thing("sha256:0c81", "NodeCode", "S1LN");
    for (const d of [a, b, g]) api.addDevice(d);
    api.link(a, "NodeCode", [node]);
    api.link(b, "NodeCode", [node]);
    api.link(node, "Device", [a, b, g]);
    const own: Array<[Thing, Thing[]]> = [];
    for (let i = 0; i < SERVICES; i++) {
      const n = String(i).padStart(2, "0");
      const name = `LONG-SVC-${n}-`.padEnd(nameLength, "Z");
      // a link with no interface name cannot be placed, so each service gets an unplaced-links warning naming it
      const link = thing(`sha256:c9${n}`, "PhysicalInterface", "s1ln-e-701", {
        deviceName: "s1ln-e-701",
        operationalState: "Down",
        administrativeState: "Up",
      });
      own.push([svc(`sha256:c5${n}`, name, { state: "Active" }), [link]]);
    }
    api.setWalk(a, "Service", 2, lpeWalk(a, own));
    api.setWalk(b, "Service", 2, lpeWalk(b, []));
    return api;
  }

  async function capped(api: FakeApi, maxResponseBytes: number, gzip: boolean): Promise<Reply> {
    const s = await startAdapter({ api, now: () => NOW, cacheTtlMs: TTL_MS, maxResponseBytes });
    try {
      return await postResolve(s.base, resolveRequest(BOXES, { requestId: "req-long-names", maxCandidates: 1_000_000 }), { acceptGzip: gzip });
    } finally {
      await s.close();
    }
  }

  /** The bytes every grounded answer holds whatever it cuts: the answer with no resources and no issues at all. */
  function groundedFloor(full: ResolveResponseBody): number {
    assert.ok(full.knowledge, "the uncapped answer carries knowledge");
    const bare: ResolveResponseBody = { ...full, knowledge: { ...full.knowledge, resources: [] } };
    delete bare.issues;
    return Buffer.byteLength(JSON.stringify(bare));
  }

  function assertBoundedIssues(body: ResolveResponseBody, label: string): void {
    const issues = body.issues ?? [];
    assert.ok(issues.length <= ISSUES_MAX, `${label}: ${issues.length} issues, at most ${ISSUES_MAX}`);
    const unplaced = issues.filter((i) => i.code === "unplaced-links");
    assert.ok(unplaced.length <= UNPLACED_ISSUES_MAX, `${label}: ${unplaced.length} unplaced-links issues, at most ${UNPLACED_ISSUES_MAX}`);
    const tooLong = issues.filter((i) => i.code === "id-too-long");
    assert.ok(tooLong.length <= ID_TOO_LONG_ISSUES_MAX, `${label}: ${tooLong.length} id-too-long issues, at most ${ID_TOO_LONG_ISSUES_MAX}`);
    for (const issue of issues) {
      const id = issue.id ?? "";
      const message = issue.message ?? "";
      assert.ok(id.length <= ISSUE_ID_MAX, `${label}: an ${issue.code} issue's id is ${id.length} characters, at most ${ISSUE_ID_MAX}`);
      assert.ok(message.length <= ISSUE_MESSAGE_MAX, `${label}: an ${issue.code} issue's message is ${message.length} characters, at most ${ISSUE_MESSAGE_MAX}`);
    }
  }

  /** `unavailable` with one short fixed issue: no knowledge, no KP version, and nothing quoted from Episteme. */
  function assertTooBigToSend(body: ResolveResponseBody, label: string): void {
    assert.equal(body.status, "unavailable", `${label}: even the smallest grounded answer cannot fit, so unavailable; issues: ${short(body.issues)}`);
    assert.equal(body.knowledge, undefined, `${label}: no knowledge`);
    assert.equal(body.kpVersion, undefined, `${label}: no KP version`);
    assert.equal(body.issues?.length, 1, `${label}: exactly one issue; issues: ${short(body.issues)}`);
    const [issue] = body.issues ?? [];
    assert.equal(issue?.severity, "error", `${label}: the issue is an error`);
    assert.equal(issue?.id, undefined, `${label}: the fixed issue names no resource`);
    assert.ok((issue?.message ?? "").length <= FIXED_MESSAGE_MAX, `${label}: the message is ${(issue?.message ?? "").length} characters, at most ${FIXED_MESSAGE_MAX}`);
    assert.ok(!JSON.stringify(body).includes("LONG-SVC"), `${label}: the answer quotes no upstream service name`);
  }

  for (const gzip of [false, true]) {
    const how = gzip ? "gzip" : "plain";

    it(`${how}: with no size pressure each issue id is at most ${ISSUE_ID_MAX} characters and each message at most ${ISSUE_MESSAGE_MAX}`, async () => {
      const body = okBody(await capped(longNameSite(4_000), NO_PRESSURE, gzip));
      assert.equal(body.status, "partial", `status; issues: ${short(body.issues)}`);
      // round 4: every service here is named over 256 characters, so each is left out and reported as id-too-long
      assert.ok((body.issues ?? []).some((i) => i.code === "id-too-long"), `the long-named services are reported; issues: ${short(body.issues)}`);
      assertBoundedIssues(body, "no size pressure");
    });

    it(`${how}: a cap below the smallest grounded answer: unavailable with one short fixed issue, within the cap`, async () => {
      const floor = groundedFloor(okBody(await capped(longNameSite(4_000), NO_PRESSURE, gzip)));
      for (const cap of [floor - 1, floor - 600]) {
        const reply = await capped(longNameSite(4_000), cap, gzip);
        assert.ok(decodedBytes(reply) <= cap, `cap ${cap}: the decoded body is ${decodedBytes(reply)} bytes`);
        assertTooBigToSend(okBody(reply), `cap ${cap}`);
      }
    });

    it(`${how}: every cap from the smallest grounded answer up: within the cap, and partial with a bounded issue list or unavailable`, async () => {
      const fullReply = await capped(longNameSite(4_000), NO_PRESSURE, gzip);
      const floor = groundedFloor(okBody(fullReply));
      const size = decodedBytes(fullReply);
      // round 4: the long-named services are left out, so the full answer is smaller; only caps below it apply
      for (const cap of [floor, floor + 4_096, 16_384, 65_536, size - 1].filter((c) => c < size)) {
        const reply = await capped(longNameSite(4_000), cap, gzip);
        const body = okBody(reply);
        assert.ok(decodedBytes(reply) <= cap, `cap ${cap} (full answer ${size} bytes): the decoded body is ${decodedBytes(reply)} bytes; status ${body.status}`);
        if (body.status === "unavailable") {
          assertTooBigToSend(body, `cap ${cap}`);
          continue;
        }
        assert.equal(body.status, "partial", `cap ${cap}: status`);
        assert.ok((body.issues ?? []).some((i) => i.code === "truncated"), `cap ${cap}: a truncated warning; issues: ${short(body.issues)}`);
        assertBoundedIssues(body, `cap ${cap}`);
        assert.deepEqual(treeProblems(body), [], `cap ${cap}: every containment link resolves`);
      }
    });
  }

  it("the issue of an answer that cannot fit is fixed: the same for other service names, plain or gzip", async () => {
    const floor = groundedFloor(okBody(await capped(longNameSite(4_000), NO_PRESSURE, false)));
    const plain = okBody(await capped(longNameSite(4_000), floor - 1, false));
    const gzipped = okBody(await capped(longNameSite(3_000), floor - 1, true));
    assertTooBigToSend(plain, "4,000-character names, plain");
    assertTooBigToSend(gzipped, "3,000-character names, gzip");
    assert.deepEqual(gzipped.issues, plain.issues, "the same fixed issue");
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("CR-005: links that cannot be placed (no device or interface name)", () => {
  const unplacedIssues = (body: ResolveResponseBody) => (body.issues ?? []).filter((i) => i.code === "unplaced-links");
  /** The issue names the service in its `id` (the resource the finding is about) or in its message. */
  const names = (issue: { id?: string; message?: string }, service: string) => issue.id === service || (issue.message ?? "").includes(service);

  for (const [kind, bad] of [
    ["SPE", "no-device-name"],
    ["SPE", "no-interface-name"],
    ["ASR_9010", "no-interface-name"],
  ] as const) {
    it(`${kind} pair, a service with one placeable link and one with ${bad.replaceAll("-", " ")}: partial, an unplaced-links warning naming it`, async () => {
      const { api, boxes, goodPort } = unplacedSite(kind, bad);
      const body = okBody(await resolveOn(api, boxes));
      assert.equal(body.status, "partial", `status; issues: ${JSON.stringify(body.issues)}`);
      assert.equal(body.completeness, "partial");
      const issues = unplacedIssues(body);
      assert.ok(issues.length > 0, `an unplaced-links issue; issues: ${JSON.stringify(body.issues)}`);
      assert.deepEqual(issues.map((i) => i.severity), issues.map(() => "warning"), "each unplaced-links issue is a warning");
      assert.ok(issues.some((i) => names(i, "UP-1")), `an unplaced-links issue names UP-1 in its id or message: ${JSON.stringify(issues)}`);
      assert.ok(!issues.some((i) => names(i, "UP-2")), `no unplaced-links issue names UP-2, whose link placed: ${JSON.stringify(issues)}`);

      assert.deepEqual(linksOf(nodeById(body, "UP-1"), "carriedOn"), [goodPort], "the placeable link is still there");
      assertPort(nodeById(body, goodPort), { operationallyUp: 1, administrativelyUp: 1, serviceCount: 1 });
      const values = currentValues(nodeById(body, "UP-1"));
      assert.deepEqual(
        { linksTotal: values.linksTotal, linksUp: values.linksUp, linksFault: values.linksFault, linksOff: values.linksOff },
        { linksTotal: 1, linksUp: 1, linksFault: 0, linksOff: 0 },
        "the link metrics count placed links only",
      );
      assert.deepEqual(treeProblems(body), []);
    });
  }

  for (const kind of ["SPE", "ASR_9010"] as const) {
    it(`${kind} pair whose links all place: ok and complete, with no unplaced-links issue`, async () => {
      const { api, boxes, goodPort } = unplacedSite(kind, "none");
      const body = okBody(await resolveOn(api, boxes));
      assert.equal(body.status, "ok");
      assert.equal(body.completeness, "complete");
      assert.deepEqual(unplacedIssues(body), []);
      assert.deepEqual(linksOf(nodeById(body, "UP-1"), "carriedOn"), [goodPort]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------

describe("round 4, item 4: an id over 256 characters (the schema's resourceId limit) is left out", () => {
  const RESOURCE_ID_MAX = 256;
  const MESSAGE_MAX = 512;
  /** Pinned: the warning's code. */
  const CODE = "id-too-long";
  const SHORT = 40;
  const tooLongIssues = (body: ResolveResponseBody) => (body.issues ?? []).filter((i) => i.code === CODE);
  /** Every id the answer carries: each node's and each relationship's. */
  const idsIn = (body: ResolveResponseBody) => allNodes(body).flatMap((n) => [n.resourceId, ...(n.relationships ?? []).map((r) => r.resourceId)]);

  /** A warning with no `id` that quotes the over-long id cut short in its message. */
  function assertTooLongWarning(body: ResolveResponseBody, longId: string): void {
    const issue = tooLongIssues(body).find((i) => (i.message ?? "").includes(longId.slice(0, SHORT)));
    assert.ok(issue, `an ${CODE} issue quotes the start of the over-long id in its message; issues: ${JSON.stringify(body.issues)?.slice(0, 600)}`);
    assert.equal(issue.severity, "warning", "the issue is a warning");
    assert.equal(issue.id, undefined, "the issue has no id: the over-long id cannot be one");
    const message = issue.message ?? "";
    assert.ok(!message.includes(longId), "the message quotes the over-long id cut short, not whole");
    assert.ok(message.length <= MESSAGE_MAX, `the message is ${message.length} characters, at most ${MESSAGE_MAX}`);
  }

  for (const kind of ["ASR_9010", "SPE"] as const) {
    it(`${kind} pair, a service named with 257 characters: left out with its supportedBy and carriedOn links; partial with an ${CODE} warning`, async () => {
      const site = longIdSite(kind, { serviceName: 257, portId: 40 });
      const body = okBody(await resolveOn(site.api, site.boxes));
      assert.equal(body.status, "partial", `status; issues: ${JSON.stringify(body.issues)?.slice(0, 600)}`);
      assert.equal(body.completeness, "partial");
      assert.deepEqual(idsIn(body).filter((id) => id.length > RESOURCE_ID_MAX).map((id) => id.length), [], "no node or link carries an id over 256 characters");
      assert.ok(!idsIn(body).includes(site.longService), "nothing names the left-out service");
      assert.deepEqual(idsOf(ofType(body, "service")), ["OK-1", "OK-2", "PORT-1"], "the other services are kept");
      assert.deepEqual(linksOf(nodeById(body, "OK-1"), "supportedBy"), [site.boxes[0]], "a kept service keeps its links");
      assertTooLongWarning(body, site.longService);
      assert.deepEqual(treeProblems(body), []);
    });

    it(`${kind} pair, a port whose id would be 257 characters: left out with the carriedOn link to it; partial with an ${CODE} warning`, async () => {
      const site = longIdSite(kind, { serviceName: 40, portId: 257 });
      assert.equal(site.longPortId.length, 257);
      const body = okBody(await resolveOn(site.api, site.boxes));
      assert.equal(body.status, "partial", `status; issues: ${JSON.stringify(body.issues)?.slice(0, 600)}`);
      assert.equal(body.completeness, "partial");
      assert.deepEqual(idsIn(body).filter((id) => id.length > RESOURCE_ID_MAX).map((id) => id.length), [], "no node or link carries an id over 256 characters");
      assert.deepEqual(linksOf(nodeById(body, "PORT-1"), "carriedOn"), [site.shortPortId], "the service keeps its other port only");
      nodeById(body, site.shortPortId);
      assertTooLongWarning(body, site.longPortId);
      assert.deepEqual(treeProblems(body), []);
    });

    it(`${kind} pair, a service name and a port id of exactly 256 characters: kept, ok and complete`, async () => {
      const site = longIdSite(kind, { serviceName: 256, portId: 256 });
      assert.deepEqual([site.longService.length, site.longPortId.length], [256, 256]);
      const body = okBody(await resolveOn(site.api, site.boxes));
      assert.equal(body.status, "ok", `status; issues: ${JSON.stringify(body.issues)?.slice(0, 600)}`);
      assert.equal(body.completeness, "complete");
      assert.deepEqual(tooLongIssues(body), []);
      assert.deepEqual(linksOf(nodeById(body, site.longService), "supportedBy"), [site.boxes[0]]);
      assert.deepEqual(linksOf(nodeById(body, "PORT-1"), "carriedOn"), sorted([site.shortPortId, site.longPortId]));
      nodeById(body, site.longPortId);
      assert.deepEqual(treeProblems(body), []);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------

describe("freshness and the result cache", () => {
  async function twoCalls(first: ResolveRequestBody, second: ResolveRequestBody, advanceMs: number, between?: (api: FakeApi) => void) {
    const { api } = speSite();
    let clock = NOW.getTime();
    const s = await startAdapter({ api, now: () => new Date(clock), cacheTtlMs: TTL_MS });
    try {
      const a = okBody(await postResolve(s.base, first));
      const afterFirst = api.calls.length;
      clock += advanceMs;
      between?.(api);
      const b = okBody(await postResolve(s.base, second));
      return { a, b, api, firstCalls: api.calls.slice(0, afterFirst), secondCalls: api.calls.slice(afterFirst) };
    } finally {
      await s.close();
    }
  }

  it("cached-ok reuses a recent answer without calling Episteme, but echoes the new request's identity", async () => {
    const { a, b, firstCalls, secondCalls } = await twoCalls(
      resolveRequest(SPE, { mode: "cached-ok", requestId: "req-c1", correlationId: "corr-c1" }),
      resolveRequest(SPE, { mode: "cached-ok", requestId: "req-c2", correlationId: "corr-c2" }),
      10_000,
    );
    assert.equal(a.status, "ok");
    assert.ok(firstCalls.length > 0);
    assert.deepEqual(secondCalls, [], "the second answer comes from the cache");
    assert.equal(b.status, "ok");
    assert.equal(b.requestId, "req-c2");
    assert.equal(b.correlationId, "corr-c2");
    assert.deepEqual(b.knowledge?.resources, a.knowledge?.resources);
  });

  // Round 4: with the graph unchanged, a fresh-required request is answered from the cache after one probe call
  // (contract-builds.test.ts, item 3), so this case reloads the graph between the two calls.
  it("fresh-required after the graph was reloaded skips the cached answer and asks Episteme again", async () => {
    const { b, firstCalls, secondCalls } = await twoCalls(
      resolveRequest(SPE, { mode: "fresh-required", requestId: "req-f1" }),
      resolveRequest(SPE, { mode: "fresh-required", requestId: "req-f2" }),
      10_000,
      (api) => api.reload({ id: "0f6c1e2a-0000-4000-8000-000000001201", loadedAt: "2026-12-01T02:40:00Z", dataAsOf: "2026-12-01" }),
    );
    assert.equal(b.status, "ok");
    assert.equal(b.kpVersion?.version, "2026-12-01", "the answer is from the reloaded graph");
    assert.deepEqual(sorted(secondCalls), sorted(firstCalls), "the same Episteme calls again");
  });

  it("cached-ok does not reuse an answer older than maxAgeSeconds.default", async () => {
    const { b, firstCalls, secondCalls } = await twoCalls(
      resolveRequest(SPE, { mode: "cached-ok", maxAgeSeconds: 60, requestId: "req-a1" }),
      resolveRequest(SPE, { mode: "cached-ok", maxAgeSeconds: 60, requestId: "req-a2" }),
      61_000, // past maxAgeSeconds, still inside the 120 s cache TTL
    );
    assert.equal(b.status, "ok");
    assert.deepEqual(sorted(secondCalls), sorted(firstCalls), "an answer older than maxAgeSeconds is rebuilt");
  });

  it("never caches a failure: the next cached-ok call asks Episteme again", async () => {
    const { api } = speSite();
    api.failWith(upstream("UPSTREAM_UNREACHABLE", "Could not reach Episteme."));
    const s = await startAdapter({ api, now: () => NOW, cacheTtlMs: TTL_MS });
    try {
      const down = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-x1" })));
      assert.equal(down.status, "unavailable");
      api.recover();
      const up = okBody(await postResolve(s.base, resolveRequest(SPE, { mode: "cached-ok", requestId: "req-x2" })));
      assert.equal(up.status, "ok");
    } finally {
      await s.close();
    }
  });
});
