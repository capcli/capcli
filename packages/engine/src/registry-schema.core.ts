import {
  DiagCode,
  type EndpointRef,
  type JcsObject,
  type JcsValue,
  type SchemaMetaMap,
  type SchemaNode,
  type VaultRef,
  createCapcliError,
  decodeSchemaNodeCore,
  isArrayOf,
  isEndpointRef,
  isJcsObject,
  isVaultRef,
  objectEntries,
  reqPlainObj,
  reqStr,
} from "@capcli/protocol";

export const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] =>
  objectEntries(reqPlainObj(rec, key)).map(([k, v]) => {
    if (!isJcsObject(v)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${key}.${k} must be a plain object` });
    return [k, v];
  });

export const reqObjArr = (rec: JcsObject, key: string): readonly JcsObject[] => {
  const v = rec[key];
  if (!isArrayOf(v) || !v.every(isJcsObject))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${key} must be object[]` });
  return v;
};

export const toVaultRef = (raw: string, label: string): VaultRef => {
  if (!isVaultRef(raw)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} must be vault:// ref` });
  return raw;
};

export const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
  const raw = reqStr(rec, key);
  if (!isEndpointRef(raw)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${key} must be endpoint:// ref` });
  return raw;
};

export const decodeSchemaMetaMapCore = (v: JcsValue | undefined): SchemaMetaMap | undefined => {
  if (!isJcsObject(v)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, value] of objectEntries(v)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[k] = value;
  }
  return out;
};

const decodeSchemaNode = (v: JcsValue): SchemaNode =>
  decodeSchemaNodeCore(v, "registry schema", (remedy) => {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy, culprit: "engine" });
  });

export const reqSchema = (rec: JcsObject, key: string): SchemaNode => {
  const v = rec[key];
  if (v === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${key} is required` });
  return decodeSchemaNode(v);
};

export const optSchema = (rec: JcsObject, key: string): SchemaNode | null =>
  rec[key] === null || rec[key] === undefined ? null : decodeSchemaNode(rec[key]);
