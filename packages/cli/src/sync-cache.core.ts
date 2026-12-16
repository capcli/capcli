import { type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
import type { EntityPolicyConfig, EntityRecord, JsonObject } from "@dyffr/contracts";

export function buildSyncCacheDdlCore(): string {
  return "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))";
}

export function buildMasterHmacInputCore(masterKey: string): string {
  return `capcli:dyffr_hmac:${masterKey}`;
}

export function assertSafeIdentifierCore(id: string): string {
  if (!/^[a-z0-9_]+$/.test(id)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid identifier ${id}`);
  return id;
}

export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
  if (registryJson === null) {
    throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
  }
  throw new UnimplementedError(`syncCache.extractRegistryView(${viewId})`);
}
export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
  const parts = partitionColumns(entry);
  return {
    key: entry.key_col,
    identity: parts.identity,
    volatile: parts.volatile,
    secret: parts.secret,
    noise: parts.noise,
  };
}

function partitionColumns(entry: RegistryViewEntry): {
  readonly identity: readonly string[];
  readonly volatile: readonly string[];
  readonly secret: readonly string[];
  readonly noise: readonly string[];
} {
  const identity: string[] = [];
  const volatile: string[] = [];
  const secret: string[] = [];
  const noise: string[] = [];
  for (const col of entry.columns) {
    const fieldClass = col.field_class;
    if (fieldClass === "identity") identity.push(col.name);
    if (fieldClass === "volatile") volatile.push(col.name);
    if (fieldClass === "secret") secret.push(col.name);
    if (fieldClass === "noise") noise.push(col.name);
  }
  return { identity, volatile, secret, noise };
}

export function buildAuthzIdentityCore(principal: string, scopeKey: string): { readonly principal: string; readonly scope: string } {
  return { principal, scope: scopeKey };
}

export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
  return { view: viewId, scope_key: scopeKey, params };
}

export function mergeFenceFieldsCore(fields: readonly string[] | undefined, fenceCols: readonly string[]): readonly string[] | undefined {
  if (fields === undefined || fenceCols.length === 0) return fields;
  const merged = new Set(fields);
  for (const col of fenceCols) merged.add(col);
  return [...merged];
}

export function buildWriteScopeFiltersCore(scopeKey: string, targetKey: string): Readonly<Record<string, string>> {
  return targetKey.length > 0 ? { scope_key: scopeKey, target_key: targetKey } : { scope_key: scopeKey };
}
