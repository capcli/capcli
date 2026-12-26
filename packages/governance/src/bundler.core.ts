import { DiagCode, type JcsValue, createCapcliError, fromEntries, isArrayOf, isJcsObject, objectEntries, parseJcs } from "@capcli/protocol";
import type { ScenarioRunOutcome } from "./verify.types.js";

export interface StagedLoadResult {
  readonly rawCells: readonly JcsValue[];
  readonly rawResources: readonly JcsValue[];
  readonly rawExternalViews: readonly JcsValue[];
  readonly errors: Readonly<Record<string, string>>;
}

const parseRawErrors = (raw: JcsValue | undefined): Readonly<Record<string, string>> =>
  isJcsObject(raw) ? fromEntries(objectEntries(raw).flatMap(([path, v]) => (typeof v === "string" ? ([[path, v]] as const) : []))) : {};

/** Pure decoder for the staged descriptor loader's stdout document. */
export function parseLoadResult(text: string): StagedLoadResult {
  const doc = parseJcs(text);
  if (!isJcsObject(doc))
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "descriptor loader output not an object", culprit: "cell" });
  if (!isArrayOf(doc["cells"]))
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "descriptor loader cells must be an array", culprit: "cell" });
  if (!isArrayOf(doc["resources"]))
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: "descriptor loader resources must be an array", culprit: "cell" });
  if (!isArrayOf(doc["externalViews"]))
    throw createCapcliError({
      code: DiagCode.E_VERIFY_COMPILE,
      remedy: "descriptor loader externalViews must be an array",
      culprit: "cell",
    });
  const rawCells: readonly JcsValue[] = doc["cells"];
  const rawResources: readonly JcsValue[] = doc["resources"];
  const rawExternalViews: readonly JcsValue[] = doc["externalViews"];
  return { rawCells, rawResources, rawExternalViews, errors: parseRawErrors(doc["errors"]) };
}

/** Pure decoder for the scenario runner's stdout document; null when malformed. */
export function parseScenarioOutcomes(text: string): readonly ScenarioRunOutcome[] | null {
  let doc: JcsValue;
  try {
    doc = parseJcs(text);
  } catch {
    return null;
  }
  if (!isJcsObject(doc) || !isArrayOf(doc["outcomes"])) return null;
  return doc["outcomes"].filter(isJcsObject).map((v) => ({
    id: typeof v["id"] === "string" ? v["id"] : "scenario",
    ok: v["ok"] === true,
    code: typeof v["code"] === "string" && v["code"].length > 0 ? v["code"] : DiagCode.E_VERIFY_SCENARIO,
    message: typeof v["message"] === "string" ? v["message"] : "scenario failure",
  }));
}
