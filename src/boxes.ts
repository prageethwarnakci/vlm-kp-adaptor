import type { BoxKind, DestinationKind, Thing } from "./types.ts";

/** The ontology calls the ASR-9010 the legacy LPE and the ASR-9903 its refresh target. */
export const LEGACY_LPE_MODEL = "Cisco ASR-9010";
export const REFRESH_LPE_MODEL = "Cisco ASR-9903";

const SPE = /-SPE-/i;

/**
 * Which kind of old box this is. The knowledge plane decides what to send (two 9010s, two SPEs or one of
 * each); the adapter only needs the kind of each box to pick the right rules for it.
 */
export function detectKind(device: Thing): BoxKind | undefined {
  if (device.fields.manufacturerTypeName === LEGACY_LPE_MODEL) return "ASR_9010";
  if (SPE.test(device.name)) return "SPE";
  return undefined;
}

export function replacementKind(kind: BoxKind): DestinationKind {
  return kind === "SPE" ? "SPE" : "ASR_9903";
}

export function isBoxOfKind(device: Thing, kind: DestinationKind): boolean {
  return kind === "SPE" ? SPE.test(device.name) : device.fields.manufacturerTypeName === REFRESH_LPE_MODEL;
}

/**
 * "New" box rule. The data has no explicit legacy/new flag, so a box counts as new when it is
 * planned: lifecycle Planned or Design-Approved, or resource status Plan-Create.
 */
export function isNewBox(device: Thing): boolean {
  const lifecycle = device.fields.lifecycleStatus;
  return lifecycle === "Planned" || lifecycle === "Design-Approved" || device.fields.resourceStatus === "Plan-Create";
}
