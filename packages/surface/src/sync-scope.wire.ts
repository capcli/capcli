import type { ViewSpec } from "@capcli/protocol";
import { type FrameResult, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import type { JsonObject, ScopeMetadata } from "@dyffr/contracts";
import { assertScopeCompatible } from "@dyffr/viewsig";
import { compileEntityPolicyConfigCore } from "./sync-entity-policy.core.js";
import { buildAuthzIdentityCore, buildAuthzIdentityKeyCore, buildQueryFiltersCore, mergeKnownFieldsCore } from "./sync-scope-meta.core.js";
import type { CachedBaselineRecord, SyncScopeMeta, SyncSession } from "./transport.types.js";

export function buildSyncScopeMeta(input: {
  readonly session: SyncSession;
  readonly entry: ViewSpec;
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

export const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundle_sha !== activeBundleSha;

interface SaveSyncStateInput {
  readonly session: SyncSession;
  readonly scopeMeta: ScopeMetadata;
  readonly fieldsEntry: FrameResult["fieldsEntry"];
  readonly state_digest: string;
  readonly cas: string;
  readonly entities: readonly JsonObject[];
  readonly read_epoch: number;
}

export function saveSyncState(input: SaveSyncStateInput): void {
  const { session, scopeMeta, fieldsEntry, state_digest, cas, entities, read_epoch } = input;
  const knownFields = mergeKnownFieldsCore(scopeMeta.known_fields, fieldsEntry);
  session.syncDb.putState(
    { ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) },
    { scope: scopeMeta.scope, state_digest, cas, entities, read_epoch, bundle_sha: session.active_bundle_sha },
  );
}

export async function assertSyncScopeCompatible(input: {
  readonly session: SyncSession;
  readonly tokenScope: string | null;
  readonly defaultReadScope: string;
  readonly viewId: string;
  readonly params: JsonObject;
  readonly schemaHash: string;
}): Promise<void> {
  const { session, tokenScope, defaultReadScope, viewId, params, schemaHash } = input;
  await assertScopeCompatible({
    tokenScope,
    defaultReadScope,
    expectedWriteScopeFilters: buildQueryFiltersCore(viewId, session.scopeKey, params),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(session.principal, session.scopeKey),
    expectedSchemaHash: schemaHash,
    resolveScopeMeta: (scope: string) => session.syncDb.getScopeMeta(scope),
  });
}
