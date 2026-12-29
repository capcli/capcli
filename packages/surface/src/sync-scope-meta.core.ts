import { DiagCode, createCapcliError, isArrayOf, isJcsObject, objectEntries, parseJsonValue } from "@capcli/protocol";
import { type AuthzIdentity, type JsonObject, type JsonValue, type ScopeMetadata, findUniquePrefixHit } from "@dyffr/contracts";
import type { BaselineCandidateRow, ScopeMetaCandidateRow } from "./transport.types.js";

export function buildAuthzIdentityCore(principal: string, scopeKey: string): AuthzIdentity {
  return { principal, scope: scopeKey };
}
export function buildAuthzIdentityKeyCore(principal: string, scopeKey: string): string {
  return `${principal}:${scopeKey}`;
}
export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
  return { view: viewId, scope_key: scopeKey, params };
}
function parseKnownFieldsCore(raw: JsonValue | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  if (raw === undefined || !isJcsObject(raw)) return undefined;
  const out: Record<string, readonly string[]> = {};
  for (const [digest, list] of objectEntries(raw)) {
    if (isArrayOf(list)) out[digest] = list.filter((item): item is string => typeof item === "string");
  }
  return out;
}
export function parseScopeMetadataCore(raw: string | null): ScopeMetadata | null {
  if (raw === null) return null;
  let parsed: ReturnType<typeof parseJsonValue>;
  try {
    parsed = parseJsonValue(raw);
  } catch {
    return null;
  }
  if (parsed === null || !isJcsObject(parsed)) return null;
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
  rows: readonly BaselineCandidateRow[],
  scopeOrPrefix: string,
  stateOrPrefix: string,
): BaselineCandidateRow | null {
  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
  if (scopeHit === "miss") return null;
  if (scopeHit === "ambiguous")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ambiguous baseline scope prefix ${scopeOrPrefix}` });
  const scopedRows = rows.filter((r) => r.scope === scopeHit);
  const stateHit = findUniquePrefixHit(
    scopedRows.map((r) => r.state_digest),
    stateOrPrefix,
  );
  if (stateHit === "miss") return null;
  if (stateHit === "ambiguous")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ambiguous baseline state prefix ${stateOrPrefix}` });
  const row = scopedRows.find((r) => r.state_digest === stateHit);
  if (row === undefined) return null;
  return {
    scope: row.scope,
    state_digest: row.state_digest,
    cas: row.cas,
    read_epoch: row.read_epoch,
    bundle_sha: row.bundle_sha,
  };
}
export function resolveScopeMetaPrefixHitCore(rows: readonly ScopeMetaCandidateRow[], scopeOrPrefix: string): string | null {
  const hit = findUniquePrefixHit(
    rows.map((r) => r.scope),
    scopeOrPrefix,
  );
  if (hit === "miss") return null;
  if (hit === "ambiguous")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ambiguous scope prefix ${scopeOrPrefix}` });
  return rows.find((r) => r.scope === hit)?.meta_json ?? null;
}

export function extractScopeParamsCore(scopeMeta: ScopeMetadata): JsonObject {
  const filters = scopeMeta.canonical_filters;
  return isJcsObject(filters) && isJcsObject(filters["params"]) ? filters["params"] : {};
}
