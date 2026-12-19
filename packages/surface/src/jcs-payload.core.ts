import {
  type JcsObject,
  type JcsValue,
  assertStrictJcs,
  createCapcliError,
  getDotPath,
  isJcsObject,
  stripUndefined,
} from "@capcli/protocol";

export function toJcsObjectCore(value: object): JcsObject {
  const jcs: JcsValue = assertStrictJcs(stripUndefined(value));
  if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  return jcs;
}

export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  const dot = getDotPath(data, pickPath);
  // A missing key and a literal null value are distinct outcomes: a literal null
  // resolves (found) and is returned; a path that does not resolve fails loudly.
  if (!dot.found) throw createCapcliError("E_CONTRACT_VIOLATION", `pick path not found: ${pickPath}`);
  return dot.value;
}
