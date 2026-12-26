import {
  DiagCode,
  type ResolvedViewEntry,
  type SchemaNode,
  type SignalPrecondition,
  type VaultRef,
  createCapcliError,
  decodePrecondition,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";

type IoResSchemaResolver = (resourceId: string, op: string) => SchemaNode | undefined;

export const ioResResolverOf =
  (registry: EngineRegistry | null | undefined): IoResSchemaResolver =>
  (resourceId, op) =>
    registry?.resources[resourceId]?.operations[op]?.res;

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

export function buildFenceViewDefCore(viewId: string, sql: string, registry: EngineRegistry | null): ResolvedViewEntry {
  const entry = registry?.views[viewId];
  if (entry === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown fence view ${viewId}`, culprit: "caller" });
  if (viewId.length === 0 || sql.length === 0 || entry.keyCol.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid view definition ${viewId}`, culprit: "engine" });
  return { id: viewId, sql, ...entry };
}

export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid lease expiry inputs", culprit: "engine" });
  }
  return nowMs + leaseTtlMs;
}

export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));
