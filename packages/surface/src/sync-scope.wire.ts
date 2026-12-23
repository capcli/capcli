import type { RegistryViewEntry } from "@capcli/protocol";
import { type FrameResult, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import type { CryptoProvider, JsonObject, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
import type { CachedBaselineRecord, SyncDbHandle, SyncScopeMeta } from "./dyffr.types.js";
import { compileEntityPolicyConfigCore } from "./sync-entity-policy.core.js";
import { buildAuthzIdentityCore, buildQueryFiltersCore, mergeKnownFieldsCore } from "./sync-scope-meta.core.js";

export function buildSyncScopeMeta(input: {
  readonly protocolVer: ProtocolVersion;
  readonly entry: RegistryViewEntry;
  readonly viewId: string;
  readonly principal: string;
  readonly scopeKey: string;
  readonly params: JsonObject;
  readonly crypto: CryptoProvider;
}): SyncScopeMeta {
  const { protocolVer, entry, viewId, principal, scopeKey, params, crypto } = input;
  const policyConfig = compileEntityPolicyConfigCore(entry);
  const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
  const codec = createCodec(policy, { crypto, protocolVer });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
  const scope = computeScope(protocolVer, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

export const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundleSha !== activeBundleSha;

interface SaveSyncStateInput {
  readonly syncDb: SyncDbHandle;
  readonly scopeMeta: ScopeMetadata;
  readonly fieldsEntry: FrameResult["fieldsEntry"];
  readonly stateDigest: string;
  readonly cas: string;
  readonly entities: readonly JsonObject[];
  readonly readEpoch: number;
  readonly bundleSha: string;
}

export function saveSyncState(input: SaveSyncStateInput): void {
  const { syncDb, scopeMeta, fieldsEntry, stateDigest, cas, entities, readEpoch, bundleSha } = input;
  const knownFields = mergeKnownFieldsCore(scopeMeta.known_fields, fieldsEntry);
  syncDb.putState(
    { ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) },
    { scope: scopeMeta.scope, stateDigest, cas, entities, readEpoch, bundleSha },
  );
}
