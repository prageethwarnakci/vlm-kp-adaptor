import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyLink, rollUp } from "../src/status.ts";
import type { Link } from "../src/types.ts";

const link = (operationalState: string, administrativeState: string, n = 0): Link => ({
  device: `s1xx-e-70${n}`,
  interface: `TenGigE0/0/0/${n}`,
  operationalState,
  administrativeState,
});
const up = (n = 0) => link("Up", "Up", n);
const fault = (n = 0) => link("Down", "Up", n);
const off = (n = 0) => link("Down", "Shutdown", n);

describe("classifyLink", () => {
  it("Up is UP", () => assert.equal(classifyLink(up()), "UP"));
  it("Down while admin Up is a FAULT", () => assert.equal(classifyLink(fault()), "FAULT"));
  it("Down while admin Shutdown is OFF, not a fault", () => assert.equal(classifyLink(off()), "OFF"));
  it("operationally Up wins even if admin says Shutdown (never seen in the data)", () =>
    assert.equal(classifyLink(link("Up", "Shutdown")), "UP"));
  it("anything not Up and not Shutdown counts as a fault, including missing values", () => {
    assert.equal(classifyLink({ device: null, interface: null, operationalState: null, administrativeState: null }), "FAULT");
  });
});

describe("rollUp", () => {
  it("no links is UNKNOWN, which is not the same as down", () => {
    const h = rollUp([]);
    assert.equal(h.status, "UNKNOWN");
    assert.deepEqual(h.links, { total: 0, up: 0, fault: 0, off: 0 });
    assert.match(h.meaning, /cannot be told/);
  });

  it("all links up is WORKING", () => {
    const h = rollUp([up(1), up(2)]);
    assert.equal(h.status, "WORKING");
    assert.equal(h.meaning, "All 2 active link(s) carrying it are up.");
    assert.deepEqual(h.faultInterfaces, []);
  });

  it("deliberately shut links are ignored when something else is up", () => {
    const h = rollUp([up(1), off(2), off(3)]);
    assert.equal(h.status, "WORKING");
    assert.deepEqual(h.links, { total: 3, up: 1, fault: 0, off: 2 });
    assert.match(h.meaning, /2 link\(s\) are deliberately shut down and ignored/);
  });

  it("some up and some faulted is DEGRADED and lists only the faulted links", () => {
    const bad = fault(2);
    const h = rollUp([up(1), bad, off(3)]);
    assert.equal(h.status, "DEGRADED");
    assert.deepEqual(h.faultInterfaces, [bad]);
    assert.equal(h.meaning, "Of 2 active link(s) carrying it, 1 up and 1 down although they should be up.");
  });

  it("none up and one faulted is DOWN", () => {
    const h = rollUp([fault(1), off(2)]);
    assert.equal(h.status, "DOWN");
    assert.equal(h.meaning, "No active link carrying it is up: 1 link(s) down although they should be up.");
  });

  it("every link shut down is OFF, never DOWN", () => {
    const h = rollUp([off(1), off(2)]);
    assert.equal(h.status, "OFF");
    assert.equal(h.faultInterfaces.length, 0);
    assert.match(h.meaning, /switched off, not faulted/);
  });

  it("a wide service warns that faults may be at other sites", () => {
    const links = [...Array.from({ length: 20 }, (_, i) => up(i)), fault(99)];
    const h = rollUp(links);
    assert.equal(h.status, "DEGRADED");
    assert.match(h.meaning, /It spans 21 links, so these faults may be at other sites\./);
  });

  it("a narrow degraded service has no wide-service warning", () => {
    assert.doesNotMatch(rollUp([up(1), fault(2)]).meaning, /other sites/);
  });

  describe("scope", () => {
    it("OWN_INTERFACES speaks about this box and never blames other sites", () => {
      const links = [...Array.from({ length: 20 }, (_, i) => up(i)), fault(99)];
      const h = rollUp(links, "OWN_INTERFACES");
      assert.equal(h.status, "DEGRADED");
      assert.equal(h.meaning, "Of 21 active link(s) of this box carrying it, 20 up and 1 down although they should be up.");
      assert.doesNotMatch(h.meaning, /other sites/);
    });

    it("wording per status for OWN_INTERFACES", () => {
      assert.equal(rollUp([up(1)], "OWN_INTERFACES").meaning, "All 1 active link(s) of this box carrying it are up.");
      assert.equal(rollUp([fault(1)], "OWN_INTERFACES").meaning, "No active link of this box carrying it is up: 1 link(s) down although they should be up.");
      assert.match(rollUp([off(1)], "OWN_INTERFACES").meaning, /Every link of this box carrying it is deliberately shut down/);
      assert.match(rollUp([], "OWN_INTERFACES").meaning, /no interface of this box is recorded as carrying the service/);
    });

    it("the status itself does not depend on the scope", () => {
      for (const links of [[], [up()], [fault()], [off()], [up(), fault(1)]]) {
        assert.equal(rollUp(links, "OWN_INTERFACES").status, rollUp(links, "SERVICE_LINKS").status);
      }
    });
  });
});
