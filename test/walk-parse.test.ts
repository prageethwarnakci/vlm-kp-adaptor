import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Relationship, Walk } from "../src/types.ts";
import { ownInterfaceLinks, serviceLinks } from "../src/walk-parse.ts";
import { iface, lpeWalk, speWalk, thing } from "./helpers.ts";

const root = thing("sha256:r001", "Device", "S1XX-E-701");
const svcA = thing("sha256:5a", "Service", "SVC-A");
const svcB = thing("sha256:5b", "Service", "SVC-B");
const own1 = iface("sha256:91", "s1xx-e-701", "TenGigE0/0/0/1", "Up", "Up");
const own2 = iface("sha256:92", "s1xx-e-701", "TenGigE0/0/0/2", "Down", "Up");

describe("ownInterfaceLinks (ASR 9010)", () => {
  it("returns the box's services and its own interfaces carrying each", () => {
    const { services, links } = ownInterfaceLinks(root.kpId, lpeWalk(root, [[svcA, [own1, own2]], [svcB, []]]));
    assert.deepEqual(services.map((s) => s.name).sort(), ["SVC-A", "SVC-B"]);
    assert.equal(links.get("SVC-A")?.length, 2);
    assert.equal(links.get("SVC-B"), undefined, "a service with no interface has no entry, so it reads as UNKNOWN");
  });

  it("counts an interface once even when pages repeat it", () => {
    const walk = lpeWalk(root, [[svcA, [own1]]]);
    const doubled: Walk = { things: [...walk.things, ...walk.things], relationships: [...walk.relationships, ...walk.relationships] };
    assert.equal(ownInterfaceLinks(root.kpId, doubled).links.get("SVC-A")?.length, 1);
  });

  it("ignores interfaces of other devices and services the box does not support", () => {
    const farPi = iface("sha256:93", "s9zz-e-701", "TenGigE0/9/0/9", "Down", "Up");
    const ring = thing("sha256:5c", "Service", "SVC-RING");
    const { services, links } = ownInterfaceLinks(root.kpId, lpeWalk(root, [[svcA, [own1]]], { foreign: [[farPi, svcA]], ringOnly: [ring] }));
    assert.deepEqual(services.map((s) => s.name), ["SVC-A"]);
    assert.deepEqual(links.get("SVC-A")?.map((l) => l.operationalState), ["Up"]);
  });

  it("reads the link fields from the interface", () => {
    const { links } = ownInterfaceLinks(root.kpId, lpeWalk(root, [[svcA, [own2]]]));
    assert.deepEqual(links.get("SVC-A"), [
      { device: "s1xx-e-701", interface: "TenGigE0/0/0/2", operationalState: "Down", administrativeState: "Up" },
    ]);
  });

  it("an empty walk gives nothing", () => {
    const { services, links } = ownInterfaceLinks(root.kpId, { things: [], relationships: [] });
    assert.deepEqual(services, []);
    assert.equal(links.size, 0);
  });
});

describe("serviceLinks (SPE)", () => {
  it("returns every interface carrying each wanted service, whichever device it is on", () => {
    const farPi = iface("sha256:94", "s5ab-e-701", "TenGigE0/1/0/1", "Up", "Up");
    const links = serviceLinks([svcA, svcB], speWalk(root, [[svcA, [own1, farPi]], [svcB, []]]));
    assert.deepEqual(links.get("SVC-A")?.map((l) => l.device).sort(), ["s1xx-e-701", "s5ab-e-701"]);
    assert.equal(links.get("SVC-B"), undefined);
  });

  it("ignores interfaces of services it was not asked about, and other relationship types", () => {
    const stray: Relationship = { from: own1.kpId, type: "PORT_SUPPORTS_SERVICE", to: svcA.kpId };
    const walk = speWalk(root, [[svcA, []], [svcB, [own2]]]);
    walk.relationships.push(stray);
    const links = serviceLinks([svcA], walk);
    assert.equal(links.size, 0);
  });

  it("counts an interface once even when pages repeat it", () => {
    const walk = speWalk(root, [[svcA, [own1]]]);
    const doubled: Walk = { things: [...walk.things, ...walk.things], relationships: [...walk.relationships, ...walk.relationships] };
    assert.equal(serviceLinks([svcA], doubled).get("SVC-A")?.length, 1);
  });
});
