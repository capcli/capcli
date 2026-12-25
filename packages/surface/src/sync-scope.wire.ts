import type { RegistryViewEntry } from "@capcli/protocol";
import { type FrameResult, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import type { JsonObject, ScopeMetadata } from "@dyffr/contracts";
import { compileEntityPolicyConfigCore } from "./sync-entity-policy.core.js";
import { buildAuthzIdentityCore, buildQueryFiltersCore, mergeKnownFieldsCore } from "./sync-scope-meta.core.js";
import type { CachedBaselineRecord, SyncScopeMeta, SyncSession } from "./transport.types.js";

export function buildSyncScopeMeta(input: {
  readonly session: SyncSession;
  readonly entry: RegistryViewEntry;
  readonly viewId: string;
  readonly params: JsonObject;
}): SyncScopeMeta {
  const { session, entry, viewId, params } = input;
  const { protocolVer, principal, scopeKey, crypto } = session;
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
  readonly session: SyncSession;
  readonly scopeMeta: ScopeMetadata;
  readonly fieldsEntry: FrameResult["fieldsEntry"];
  readonly stateDigest: string;
  readonly cas: string;
  readonly entities: readonly JsonObject[];
  readonly readEpoch: number;
}

export function saveSyncState(input: SaveSyncStateInput): void {
  const { session, scopeMeta, fieldsEntry, stateDigest, cas, entities, readEpoch } = input;
  const knownFields = mergeKnownFieldsCore(scopeMeta.known_fields, fieldsEntry);
  session.syncDb.putState(
    { ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) },
    { scope: scopeMeta.scope, stateDigest, cas, entities, readEpoch, bundleSha: session.activeBundleSha },
  );
}
