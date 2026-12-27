import { assertClosedKeys } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { ExternalViewSpec, TaintPolicy } from "./external-view.types.js";
import { assertEntityId } from "./ids.core.js";
import { isArrayOf, isJcsObject, pickOneOf } from "./object.core.js";
import { reqStringParamCore } from "./param-decode.core.js";
import { type SchemaDecodeFail, decodeSchemaNodeCore } from "./schema-decode.core.js";

export const EXTERNAL_VIEW_TAINT_POLICIES: readonly TaintPolicy[] = ["aggregate", "clean_only"];

const verifyFail: SchemaDecodeFail = (remedy) => {
  throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy, culprit: "cell" });
};

export const externalViewKeyCore = (spec: ExternalViewSpec): string => `${spec.provider}.${spec.view}`;

export function decodeExternalViewSpecCore(raw: unknown, fail: SchemaDecodeFail = verifyFail): ExternalViewSpec {
  if (!isJcsObject(raw)) return fail("external view descriptor must be an object");
  assertClosedKeys(raw, ["provider", "view", "doc", "taint_policy", "params", "row", "sim_mock"], "external view descriptor");
  const provider = assertEntityId(reqStringParamCore(raw, "provider", "external view", fail), "external view provider");
  const view = assertEntityId(reqStringParamCore(raw, "view", "external view", fail), "external view view");
  const label = `external view ${provider}.${view}`;
  const taintPolicy = typeof raw["taint_policy"] === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, raw["taint_policy"]) : undefined;
  if (taintPolicy === undefined) return fail(`${label} taint_policy must be aggregate or clean_only`);
  const paramsRaw = raw["params"];
  const rowRaw = raw["row"];
  if (paramsRaw === undefined || paramsRaw === null) return fail(`${label} params missing`);
  if (rowRaw === undefined || rowRaw === null) return fail(`${label} row missing`);
  const simMockRaw = raw["sim_mock"];
  if (!isArrayOf(simMockRaw) || !simMockRaw.every(isJcsObject)) return fail(`${label} sim_mock must be an array of row objects`);
  return {
    provider,
    view,
    doc: reqStringParamCore(raw, "doc", label, fail),
    taint_policy: taintPolicy,
    params: decodeSchemaNodeCore(paramsRaw, `${label} params`, fail, 0, { strictClosedObjects: true }),
    row: decodeSchemaNodeCore(rowRaw, `${label} row`, fail, 0, { strictClosedObjects: true }),
    sim_mock: simMockRaw,
  };
}
