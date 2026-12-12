import { type RegistryViewColumn, type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
import type { EntityPolicyConfig, EntityRecord, JsonObject } from "@dyffr/contracts";
import type { CachedBaselineRecord, RawBaselineRow } from "./dyffr.types";

export function buildSyncCacheDdlCore(): string {
  return "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))";
}

export function decodeBaselineRowCore(row: RawBaselineRow | null, entities: readonly EntityRecord[]): CachedBaselineRecord | null {
  if (row === null) return null;
  return { scope: row.scope, stateDigest: row.state_digest, cas: row.cas, entities, readEpoch: row.read_epoch, bundleSha: row.bundle_sha };
}

export function encodeBaselineRowCore(record: CachedBaselineRecord): RawBaselineRow {
  return {
    scope: record.scope,
    state_digest: record.stateDigest,
    cas: record.cas,
    read_epoch: record.readEpoch,
    bundle_sha: record.bundleSha,
    entities_json: JSON.stringify(record.entities),
  };
}

export function assertSafeViewIdCore(viewId: string): string {
  if (!/^[a-z0-9_]+$/.test(viewId)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid view id ${viewId}`);
  return viewId;
}

export function resolveViewVolatileColsCore(columns: readonly RegistryViewColumn[]): readonly string[] {
  return columns.filter((c) => c.field_class === "volatile" || c.field_class === "noise").map((c) => c.name);
}

export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
  if (registryJson === null)
    throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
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

export function resolveIfStateViewMetaCore(
  _ifStateToken: string,
  _target: string,
): { readonly viewId: string; readonly requiredFields: readonly string[] } {
  throw new UnimplementedError("syncCache.resolveIfStateViewMeta");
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

export function buildQueryFiltersCore(viewId: string, scopeKey: string): JsonObject {
  return { view: viewId, scope_key: scopeKey };
}
