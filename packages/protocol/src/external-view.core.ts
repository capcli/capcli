import { assertClosedKeys, optEnum, reqNonEmptyStr } from "./decode.core.js";
import { DiagCode, decodeFail } from "./diagnostics.core.js";
import type { ExternalViewSpec, TaintPolicy } from "./external-view.types.js";
import { assertEntityId } from "./ids.core.js";
import { decodeModuleFieldsCore } from "./module.core.js";
import { isArrayOf, isJcsObject } from "./object.core.js";
import { type SchemaDecodeFail, decodeSchemaNodeCore } from "./schema-decode.core.js";

export const EXTERNAL_VIEW_TAINT_POLICIES: readonly TaintPolicy[] = ["aggregate", "clean_only"];

export const registeredViewKeyCore = (provider: string, view: string): string => `${provider}.${view}`;

export function decodeExternalViewSpecCore(
  raw: unknown,
  fail: SchemaDecodeFail = decodeFail(DiagCode.E_VERIFY_VIEW, "cell"),
): ExternalViewSpec {
  if (!isJcsObject(raw)) return fail("external view descriptor must be an object");
  assertClosedKeys(
    raw,
    ["provider", "view", "module", "visibility", "doc", "taint_policy", "params", "row", "sim_mock"],
    "external view descriptor",
  );
  const provider = assertEntityId(reqNonEmptyStr(raw, "provider", { label: "external view provider", fail }), "external view provider");
  const view = assertEntityId(reqNonEmptyStr(raw, "view", { label: "external view view", fail }), "external view view");
  const label = `external view ${registeredViewKeyCore(provider, view)}`;
  const taintPolicy = optEnum(raw, "taint_policy", EXTERNAL_VIEW_TAINT_POLICIES, { label: `${label} taint_policy`, fail });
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
    ...decodeModuleFieldsCore(raw, provider, label, fail),
    doc: reqNonEmptyStr(raw, "doc", { label: `${label} doc`, fail }),
    taint_policy: taintPolicy,
    params: decodeSchemaNodeCore(paramsRaw, `${label} params`, fail),
    row: decodeSchemaNodeCore(rowRaw, `${label} row`, fail),
    sim_mock: simMockRaw,
  };
}
