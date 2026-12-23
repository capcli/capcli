import {
  DiagCode,
  type SignalPrecondition,
  type VaultRef,
  decodePrecondition,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";

export const statusOfJson = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
};
export const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  return parsed.kind !== "io" ? [] : (registry?.resources[parsed.resourceId]?.vaultRefs ?? []);
};
export const resolveRegistry = (registry: EngineRegistry | null, rawJson: string | null): EngineRegistry | null =>
  registry ?? (rawJson !== null ? parseEngineRegistryCore(rawJson) : null);
export const parsePrecondition = (raw: string | null): SignalPrecondition | null =>
  raw === null ? null : decodePrecondition(parseJcs(raw), "precondition_json", { code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" });
