import { DiagCode, type RegistryJson, type RegistryViewEntry, createCapcliError, createNoActiveBundleError } from "@capcli/protocol";
import type { EntityPolicyConfig, EntityRecord } from "@dyffr/contracts";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core.js";

function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  if (registry === null) throw createNoActiveBundleError(`view ${viewId}`);
  const entry = registry.views[viewId];
  if (entry === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown view ${viewId}` });
  return entry;
}
export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
  const parts = partitionColumns(entry);
  return {
    key: entry.key_col,
    identity: parts.identity,
    volatile: parts.volatile,
    secret: parts.secret,
    noise: parts.noise,
    knownPaths: parts.knownPaths,
  };
}
function partitionColumns(entry: RegistryViewEntry): {
  readonly identity: readonly string[];
  readonly volatile: readonly string[];
  readonly secret: readonly string[];
  readonly noise: readonly string[];
  readonly knownPaths: readonly string[];
} {
  const identity: string[] = [];
  const volatile: string[] = [];
  const secret: string[] = [];
  const noise: string[] = [];
  const knownPaths: string[] = [];
  for (const col of entry.columns) {
    knownPaths.push(col.name);
    switch (col.field_class) {
      case "identity":
        identity.push(col.name);
        break;
      case "volatile":
        volatile.push(col.name);
        break;
      case "secret":
        secret.push(col.name);
        break;
      case "noise":
        noise.push(col.name);
        break;
    }
  }
  return { identity, volatile, secret, noise, knownPaths };
}
export function scalarFenceColsCore(entry: RegistryViewEntry): readonly string[] {
  const jsonCols = new Set(entry.columns.filter((col) => col.type === "json").map((col) => col.name));
  return entry.fence_cols.filter((col) => !jsonCols.has(col));
}
export function mergeFenceFieldsCore(fields: readonly string[] | undefined, entry: RegistryViewEntry): readonly string[] | undefined {
  if (fields === undefined) return fields;
  const merged = new Set(fields);
  for (const col of scalarFenceColsCore(entry)) merged.add(col);
  return [...merged];
}

export function resolveRegisteredViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
}
