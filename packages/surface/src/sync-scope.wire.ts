import type { RegistryViewEntry } from "@capcli/protocol";
import { type FrameResult, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import type { CryptoProvider, JsonObject, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
import type { CachedBaselineRecord, SyncDbHandle, SyncScopeMeta } from "./dyffr.types.js";
import { buildAuthzIdentityCore, buildQueryFiltersCore, compileEntityPolicyConfigCore, mergeKnownFieldsCore } from "./sync-cache.core.js";

export function buildSyncScopeMeta(
  protocolVer: ProtocolVersion,
  entry: RegistryViewEntry,
  viewId: string,
  principal: string,
  scopeKey: string,
  params: JsonObject,
  crypto: CryptoProvider,
): SyncScopeMeta {
  const policyConfig = compileEntityPolicyConfigCore(entry);
  const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
  const codec = createCodec(policy, { crypto, protocolVer });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
  const scope = computeScope(protocolVer, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

export const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundleSha !== activeBundleSha;

export function saveSyncState(
  syncDb: SyncDbHandle,
  scopeMeta: ScopeMetadata,
  fieldsEntry: FrameResult["fieldsEntry"],
  stateDigest: string,
  cas: string,
  entities: readonly JsonObject[],
  readEpoch: number,
  bundleSha: string,
): void {
  const knownFields = mergeKnownFieldsCore(scopeMeta.known_fields, fieldsEntry);
  syncDb.putState(
    { ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) },
    { scope: scopeMeta.scope, stateDigest, cas, entities, readEpoch, bundleSha },
  );
}
