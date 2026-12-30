import { DiagCode, type JcsValue, decodeStruct, fromEntries, isJcsObject, objectEntries, parseJcs } from "@capcli/protocol";
import type { ScenarioRunOutcome } from "./verify.types.js";

export interface StagedLoadResult {
  readonly rawCells: readonly JcsValue[];
  readonly rawResources: readonly JcsValue[];
  readonly rawExternalViews: readonly JcsValue[];
  readonly errors: Readonly<Record<string, string>>;
}

const parseRawErrors = (raw: JcsValue | undefined): Readonly<Record<string, string>> =>
  isJcsObject(raw) ? fromEntries(objectEntries(raw).flatMap(([path, v]) => (typeof v === "string" ? ([[path, v]] as const) : []))) : {};

export function parseLoadResult(text: string): StagedLoadResult {
  const doc = decodeStruct(
    parseJcs(text),
    {
      cells: { kind: "array", items: { kind: "jcs" }, label: "descriptor loader cells" },
      resources: { kind: "array", items: { kind: "jcs" }, label: "descriptor loader resources" },
      externalViews: { kind: "array", items: { kind: "jcs" }, label: "descriptor loader externalViews" },
      errors: { kind: "object", optional: true },
    },
    { label: "descriptor loader output", code: DiagCode.E_VERIFY_COMPILE, culprit: "cell" },
  );
  return { rawCells: doc.cells, rawResources: doc.resources, rawExternalViews: doc.externalViews, errors: parseRawErrors(doc.errors) };
}

export function parseScenarioOutcomes(text: string): readonly ScenarioRunOutcome[] | null {
  let outcomes: readonly JcsValue[];
  try {
    outcomes = decodeStruct(
      parseJcs(text),
      { outcomes: { kind: "array", items: { kind: "jcs" } } },
      { label: "scenario outcomes" },
    ).outcomes;
  } catch {
    return null;
  }
  return outcomes.filter(isJcsObject).map((v) => ({
    id: typeof v["id"] === "string" ? v["id"] : "scenario",
    ok: v["ok"] === true,
    code: typeof v["code"] === "string" && v["code"].length > 0 ? v["code"] : DiagCode.E_VERIFY_SCENARIO,
    message: typeof v["message"] === "string" ? v["message"] : "scenario failure",
  }));
}
