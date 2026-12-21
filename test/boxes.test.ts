import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectKind, isNewBox } from "../src/boxes.ts";
import { SPE_MODEL, thing } from "./helpers.ts";

describe("box rules", () => {
  const dev = (name: string, f: Record<string, string>) => thing("sha256:1", "Device", name, f);

  it("kind comes from the model for an ASR 9010 and from the name for an SPE", () => {
    assert.equal(detectKind(dev("S1XX-E-701", { manufacturerTypeName: "Cisco ASR-9010" })), "ASR_9010");
    assert.equal(detectKind(dev("ANY-NAME", { manufacturerTypeName: "Cisco ASR-9010" })), "ASR_9010");
    assert.equal(detectKind(dev("S1XX-SPE-201", { manufacturerTypeName: SPE_MODEL })), "SPE");
    assert.equal(detectKind(dev("s1xx-spe-201", {})), "SPE");
    assert.equal(detectKind(dev("S1XX-E-751", { manufacturerTypeName: "Cisco ASR-9903" })), undefined);
    assert.equal(detectKind(dev("S1XX-AST-310", {})), undefined);
  });

  it("Planned, Design-Approved and Plan-Create are new; in-service boxes are not", () => {
    assert.equal(isNewBox(dev("A", { lifecycleStatus: "Planned" })), true);
    assert.equal(isNewBox(dev("A", { lifecycleStatus: "Design-Approved" })), true);
    assert.equal(isNewBox(dev("A", { lifecycleStatus: "In-Service", resourceStatus: "Plan-Create" })), true);
    assert.equal(isNewBox(dev("A", { lifecycleStatus: "In-Service", resourceStatus: "In-Service" })), false);
    assert.equal(isNewBox(dev("A", { lifecycleStatus: "In-Service", resourceStatus: "Plan-Modify" })), false);
  });
});
