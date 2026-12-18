import { type RegistryViewColumn, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
import {
  type AuthzIdentity,
  type EntityPolicyConfig,
  type EntityRecord,
  type JsonObject,
  type JsonValue,
  type ScopeMetadata,
  findUniquePrefixHit,
  isJsonArray,
  isJsonObject,
  parseJsonValue,
} from "@dyffr/contracts";
import type { CachedBaselineRecord } from "./dyffr.types";

export function buildSyncCacheDdlCore(): string {
  return [
    "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))",
    "CREATE TABLE IF NOT EXISTS scope_meta (scope TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
  ].join("; ");
}

export function buildMasterHmacInputCore(masterKey: string): string {
  return `capcli:dyffr_hmac:${masterKey}`;
}

export function assertSafeIdentifierCore(id: string): string {
  if (!/^[a-z0-9_]+$/.test(id)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid identifier ${id}`);
  return id;
}

const COL_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

const strList = (raw: JsonValue | undefined): readonly string[] =>
  raw !== undefined && isJsonArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];

function parseViewColumns(raw: JsonValue | undefined, viewId: string): readonly RegistryViewColumn[] {
  if (raw === undefined || !isJsonArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid columns for view ${viewId}`);
  return raw.map((item) => {
    if (!isJsonObject(item) || typeof item["name"] !== "string") {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column spec in view ${viewId}`);
    }
    const colType = typeof item["type"] === "string" ? COL_TYPES.find((t) => t === item["type"]) : undefined;
    const fieldClass = typeof item["field_class"] === "string" ? FIELD_CLASSES.find((f) => f === item["field_class"]) : undefined;
    if (colType === undefined || fieldClass === undefined) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column metadata in view ${viewId}`);
    }
    return { name: item["name"], type: colType, field_class: fieldClass };
  });
}

export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
  if (registryJson === null) {
    throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
  }
  const parsed = parseJsonValue(registryJson);
  const viewsRaw = isJsonObject(parsed) ? parsed["views"] : undefined;
  const views = viewsRaw !== undefined && isJsonObject(viewsRaw) ? viewsRaw : null;
  const entry = views !== null ? views[viewId] : undefined;
  if (entry === undefined || !isJsonObject(entry) || typeof entry["key_col"] !== "string") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
  }
  const keyCell = typeof entry["key_cell"] === "string" ? entry["key_cell"] : undefined;
  const priorityCol = typeof entry["priority_col"] === "string" ? entry["priority_col"] : undefined;
  return {
    key_col: entry["key_col"],
    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
    optional_params: strList(entry["optional_params"]),
    fence_cols: strList(entry["fence_cols"]),
    columns: parseViewColumns(entry["columns"], viewId),
  };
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
    const fieldClass = col.field_class;
    if (fieldClass === "identity") identity.push(col.name);
    if (fieldClass === "volatile") volatile.push(col.name);
    if (fieldClass === "secret") secret.push(col.name);
    if (fieldClass === "noise") noise.push(col.name);
  }
  return { identity, volatile, secret, noise, knownPaths };
}

export function buildAuthzIdentityCore(principal: string, scopeKey: string): AuthzIdentity {
  return { principal, scope: scopeKey };
}

export function buildAuthzIdentityKeyCore(principal: string, scopeKey: string): string {
  return `${principal}:${scopeKey}`;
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

function parseKnownFieldsCore(raw: JsonValue | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  if (raw === undefined || !isJsonObject(raw)) return undefined;
  const out: Record<string, readonly string[]> = {};
  for (const [digest, list] of Object.entries(raw)) {
    if (isJsonArray(list)) out[digest] = list.filter((item): item is string => typeof item === "string");
  }
  return out;
}

export function parseScopeMetadataCore(raw: string | null): ScopeMetadata | null {
  if (raw === null) return null;
  const parsed = parseJsonValue(raw);
  if (parsed === null || !isJsonObject(parsed)) return null;
  const scope = parsed["scope"];
  const command = parsed["command"];
  const authz = parsed["authz_identity"];
  const schemaHash = parsed["schema_hash"];
  if (typeof scope !== "string" || typeof command !== "string" || typeof authz !== "string" || typeof schemaHash !== "string") {
    return null;
  }
  const knownFields = parseKnownFieldsCore(parsed["known_fields"]);
  const issuedViews = parseKnownFieldsCore(parsed["issued_views"]);
  return {
    scope,
    command,
    canonical_filters: parsed["canonical_filters"] ?? null,
    authz_identity: authz,
    schema_hash: schemaHash,
    ...(knownFields !== undefined ? { known_fields: knownFields } : {}),
    ...(issuedViews !== undefined ? { issued_views: issuedViews } : {}),
  };
}

export function mergeKnownFieldsCore(
  existing: Readonly<Record<string, readonly string[]>> | undefined,
  fieldsEntry: readonly [string, readonly string[]] | undefined,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (fieldsEntry === undefined) return existing;
  return { ...(existing ?? {}), [fieldsEntry[0]]: fieldsEntry[1] };
}

export function resolveBaselinePrefixHitCore(
  rows: readonly {
    readonly scope: string;
    readonly stateDigest: string;
    readonly cas: string;
    readonly readEpoch: number;
    readonly bundleSha: string;
    readonly entitiesJson: string;
  }[],
  scopeOrPrefix: string,
  stateOrPrefix: string,
): { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null {
  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
  if (scopeHit === "miss") return null;
  if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
  const scopedRows = rows.filter((r) => r.scope === scopeHit);
  const stateHit = findUniquePrefixHit(
    scopedRows.map((r) => r.stateDigest),
    stateOrPrefix,
  );
  if (stateHit === "miss") return null;
  if (stateHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline state prefix ${stateOrPrefix}`);
  const row = scopedRows.find((r) => r.stateDigest === stateHit);
  if (row === undefined) return null;
  return {
    record: {
      scope: row.scope,
      stateDigest: row.stateDigest,
      cas: row.cas,
      entities: [],
      readEpoch: row.readEpoch,
      bundleSha: row.bundleSha,
    },
    entitiesJson: row.entitiesJson,
  };
}

export function resolveScopeMetaPrefixHitCore(
  rows: readonly { readonly scope: string; readonly metaJson: string }[],
  scopeOrPrefix: string,
): string | null {
  const hit = findUniquePrefixHit(
    rows.map((r) => r.scope),
    scopeOrPrefix,
  );
  if (hit === "miss") return null;
  if (hit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous scope prefix ${scopeOrPrefix}`);
  return rows.find((r) => r.scope === hit)?.metaJson ?? null;
}
