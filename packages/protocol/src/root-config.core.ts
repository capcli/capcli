import { assertClosedKeys, optStr, reqNonEmptyStr, reqObjValue, reqStr } from "./decode.core.js";
import { assertEntityId } from "./ids.core.js";
import { parseJcsObjectCore } from "./jcs.core.js";
import type { CapcliRootConfig } from "./system.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const ROOT_CONFIG_KEYS: readonly string[] = ["instance_id", "mirror", "endpoint", "profiles"];

function assertRootConfigKeys(doc: JcsObject): void {
  assertClosedKeys(doc, ROOT_CONFIG_KEYS, ".capcli-root");
}

function parseRootProfiles(raw: JcsValue | undefined): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  const obj = reqObjValue(raw, ".capcli-root profiles");
  const entries: Record<string, string> = {};
  for (const env of Object.keys(obj)) {
    entries[env] = reqNonEmptyStr(obj, env, { label: `.capcli-root profiles.${env}` });
  }
  return Object.freeze(entries);
}

export function parseRootConfig(rawJson: string | null): CapcliRootConfig | null {
  if (rawJson === null) return null;
  const doc = parseJcsObjectCore(rawJson, ".capcli-root");
  const instanceId = reqStr(doc, "instance_id", { label: ".capcli-root instance_id" });
  assertEntityId(instanceId, ".capcli-root instance_id");
  assertRootConfigKeys(doc);
  const mirror = optStr(doc, "mirror", { label: ".capcli-root mirror", nonEmpty: true });
  const endpoint = optStr(doc, "endpoint", { label: ".capcli-root endpoint", nonEmpty: true });
  const profiles = parseRootProfiles(doc["profiles"]);
  return Object.freeze({
    instance_id: instanceId,
    ...(mirror !== undefined ? { mirror } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
  });
}
