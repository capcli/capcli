import type { RegistryViewEntry } from "@capcli/protocol";
import { type ViewOptions, projectSync } from "@dyffr/codec";
import type { CryptoProvider, JsonObject, ParsedToken, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import type { CachedBaselineRecord, SyncDbHandle, SyncReadCycleInput, SyncReadCycleResult, SyncScopeMeta } from "./dyffr.types";
import { buildAuthzIdentityKeyCore, buildQueryFiltersCore, mergeFenceFieldsCore } from "./sync-cache.core";
import { buildSyncScopeMeta, isStaleBaseline, saveSyncState } from "./sync-scope.wire";

const UNCACHEABLE_FAST_VIEWS: readonly string[] = ["caps", "turns"];

async function checkSinceScope(
  since: ParsedToken | null,
  scope: string,
  viewId: string,
  principal: string,
  scopeKey: string,
  params: JsonObject,
  schemaHash: string,
  syncDb: SyncDbHandle,
): Promise<void> {
  if (since === null) return;
  await assertScopeCompatible({
    tokenScope: since.scope,
    defaultReadScope: scope,
    expectedWriteScopeFilters: buildQueryFiltersCore(viewId, scopeKey, params),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
    expectedSchemaHash: schemaHash,
    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
  });
}

function checkHaveAttestation(
  meta: SyncScopeMeta,
  crypto: CryptoProvider,
  protocolVer: ProtocolVersion,
  haveToken: string | undefined,
  entities: readonly JsonObject[],
): boolean {
  if (haveToken === undefined) return true;
  const expected = parseHaveAttestation(haveToken);
  const projected = entities.map((entity) => projectSync(meta.policy, entity, crypto));
  const actual = computeAttestation(protocolVer, projected, meta.policy.keyField);
  return verifyHaveAttestation(expected, actual);
}

function tryUnchangedFastPath(
  meta: SyncScopeMeta,
  since: ParsedToken | null,
  prevRecord: CachedBaselineRecord | null,
  currWriteSeq: number,
  activeBundleSha: string,
  viewOpts: ViewOptions,
  hasAttestation: boolean,
): SyncReadCycleResult | null {
  if (
    since === null ||
    prevRecord === null ||
    UNCACHEABLE_FAST_VIEWS.includes(meta.viewId) ||
    isStaleBaseline(prevRecord, activeBundleSha) ||
    hasAttestation
  )
    return null;
  const currCas = String(currWriteSeq);
  if (since.cas !== currCas) return null;
  const fast = meta.codec.tryFrameUnchanged({
    scope: meta.scope,
    since,
    currState: prevRecord.stateDigest,
    currCas,
    view: viewOpts,
    hasAttestation: false,
  });
  return fast !== null ? { frame: fast, viewSha256: "", pagination: { has_more: false, next_cursor: null } } : null;
}

function trySkipUnchangedFrame(
  meta: SyncScopeMeta,
  since: ParsedToken | null,
  prevRecord: CachedBaselineRecord | null,
  prevUsable: boolean,
  currState: string,
  cas: string,
  viewOpts: ViewOptions,
  hasAttestation: boolean,
  haveVerified: boolean,
): ReturnType<SyncScopeMeta["codec"]["tryFrameUnchanged"]> {
  if (since === null || (prevRecord !== null && !prevUsable)) return null;
  return meta.codec.tryFrameUnchanged({
    scope: meta.scope,
    since,
    currState,
    currCas: cas,
    view: viewOpts,
    hasAttestation: hasAttestation && haveVerified,
  });
}

function buildPrevFrameState(
  since: ParsedToken | null,
  prevRecord: CachedBaselineRecord | null,
  prevUsable: boolean,
  registry: ReturnType<typeof createFieldsRegistry>,
): {
  readonly state: string;
  readonly cas: string;
  readonly entities: CachedBaselineRecord["entities"];
  readonly viewSig: ParsedToken["viewSig"];
  readonly fieldsRegistry: ReturnType<typeof createFieldsRegistry>;
} | null {
  if (since === null || !prevUsable || prevRecord === null) return null;
  return { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry };
}

function buildNextScopeMeta(input: SyncReadCycleInput, meta: SyncScopeMeta, existingScopeMeta: ScopeMetadata | null): ScopeMetadata {
  return {
    scope: meta.scope,
    command: input.viewId,
    canonical_filters: buildQueryFiltersCore(input.viewId, input.scopeKey, input.params),
    authz_identity: buildAuthzIdentityKeyCore(input.principal, input.scopeKey),
    schema_hash: meta.codec.schemaHash,
    ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
    ...(existingScopeMeta?.issued_views !== undefined ? { issued_views: existingScopeMeta.issued_views } : {}),
  };
}

export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
  const meta = buildSyncScopeMeta(input.protocolVer, entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
  const existingScopeMeta = input.syncDb.getScopeMeta(meta.scope);
  const registry = createFieldsRegistry(existingScopeMeta?.known_fields);
  const viewOpts: ViewOptions = {
    ...input.view,
    fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols),
    fieldsRegistry: registry,
  };
  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
  await checkSinceScope(
    since,
    meta.scope,
    input.viewId,
    input.principal,
    input.scopeKey,
    input.params,
    meta.codec.schemaHash,
    input.syncDb,
  );
  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
  const hasAttestation = input.haveToken !== undefined;
  const fast = tryUnchangedFastPath(meta, since, prevRecord, input.currWriteSeq, input.activeBundleSha, viewOpts, hasAttestation);
  if (fast !== null) return fast;
  const snapshot = input.loadSnapshot();
  const currState = meta.codec.hashState(input.protocolVer, snapshot.items);
  const cas = String(snapshot.readEpoch);
  const haveVerified = checkHaveAttestation(meta, input.crypto, input.protocolVer, input.haveToken, snapshot.items);
  const unchanged = trySkipUnchangedFrame(meta, since, prevRecord, prevUsable, currState, cas, viewOpts, hasAttestation, haveVerified);
  if (unchanged !== null) return { frame: unchanged, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
  const prev = buildPrevFrameState(since, prevRecord, prevUsable, registry);
  const frame = meta.codec.frame({
    scope: meta.scope,
    prev,
    curr: { state: currState, cas, entities: snapshot.items },
    view: viewOpts,
    forceSnapshot: hasAttestation && !haveVerified,
    hasAttestation: hasAttestation && haveVerified,
  });
  const nextScopeMeta = buildNextScopeMeta(input, meta, existingScopeMeta);
  saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
  return { frame, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
}
