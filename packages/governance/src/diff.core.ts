/** Pure registry diffing: classification, changed cells, golden fixtures, risk card. Gate policy lives in apply-gate.core. */
import {
  type ChangeClass,
  DiagCode,
  type Diagnostic,
  type RegistryJson,
  type RiskCard,
  canonicalizeJcs,
  cmpLex,
  createDiagnostic,
  hasOwn,
  objectEntries,
} from "@capcli/protocol";
import { analyzeDeltaCore, diffGoldenNamesCore } from "./diff-delta.core.js";

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNamesCore(prevRegistry, nextRegistry).map((name) =>
    createDiagnostic({
      code: DiagCode.E_APPROVAL_REQUIRED,
      remedy: `golden fixture ${name} modified or removed`,
      culprit: "caller",
      nextCommand: "capcli apply",
    }),
  );

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (
    objectEntries(prevRegistry.cells).some(
      ([id, prev]) => !hasOwn(nextRegistry.cells, id) || (!prev.retired && nextRegistry.cells[id]?.retired === true),
    )
  )
    return "retire";
  if (checkGoldenDiffCore(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  if (delta.tightening) return "tightening";
  return delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || canonicalizeJcs(p) !== canonicalizeJcs(n);
  });
};

export const buildSemanticRiskCardCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  affectedCells: number,
): RiskCard => {
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  return {
    authority_delta: delta.authority,
    egress_delta: delta.egress,
    golden_changed: [...diffGoldenNamesCore(prevRegistry, nextRegistry)],
    affected_cells: affectedCells,
  };
};
