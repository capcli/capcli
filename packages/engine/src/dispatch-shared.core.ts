import type { RegistryJson } from "@capcli/protocol";
import {
  type CellMessageManifest,
  DiagCode,
  type ParsedSignalTarget,
  type ResolvedViewSpec,
  type SchemaNode,
  type SignalPrecondition,
  type VaultRef,
  contractFail,
  createCapcliError,
  decodePrecondition,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";

type IoResSchemaResolver = (resourceId: string, op: string) => SchemaNode | undefined;

export const ioResResolverOf =
  (registry: RegistryJson | null | undefined): IoResSchemaResolver =>
  (resourceId, op) =>
    registry?.resources[resourceId]?.operations[op]?.res;

export const statusOfJson = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
};

export const resourceVaultRefsOf = (registry: RegistryJson | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  return parsed.kind !== "io" ? [] : (registry?.resources[parsed.resourceId]?.vault_refs ?? []);
};

export const parsePrecondition = (raw: string | null): SignalPrecondition | null =>
  raw === null ? null : decodePrecondition(parseJcs(raw), "precondition_json", { code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" });

export function buildFenceViewDefCore(viewId: string, sql: string, registry: RegistryJson | null): ResolvedViewSpec {
  const entry = registry?.views[viewId];
  if (entry === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown fence view ${viewId}`, culprit: "caller" });
  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0)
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

export const requireResolvedSqlCore = (sql: string | null, remedy: string): string =>
  sql === null || sql.length === 0 ? contractFail(remedy) : sql;

export const registryMessageSpecCore = (
  registry: RegistryJson | null | undefined,
  parsed: ParsedSignalTarget,
): CellMessageManifest | undefined => (parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined);

export const requireRegistryMessageSpecCore = (
  registry: RegistryJson | null | undefined,
  parsed: ParsedSignalTarget,
  remedy: string,
): CellMessageManifest => registryMessageSpecCore(registry, parsed) ?? contractFail(remedy);
