import type { DiagnosticCode, RegistryViewEntry } from "@capcli/protocol";
import { hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import {
  type CompiledEntityPolicy,
  type CryptoProvider,
  type EntityRecord,
  type FieldsRegistry,
  type JsonObject,
  type ParsedToken,
  type ScopeMetadata,
  ViewSigError,
} from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import type {
  CachedBaselineRecord,
  EmitPreFlightResult,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncReadCycleInput,
  SyncReadCycleResult,
  SyncScopeMeta,
  SyncSnapshotPayload,
} from "./dyffr.types";
import { readEnvVarAdapter } from "./runtime.adapter";
import {
  buildAuthzIdentityCore,
  buildAuthzIdentityKeyCore,
  buildMasterHmacInputCore,
  buildQueryFiltersCore,
  buildSyncCacheDdlCore,
  buildWriteScopeFiltersCore,
  compileEntityPolicyConfigCore,
  mergeFenceFieldsCore,
  mergeKnownFieldsCore,
  parseScopeMetadataCore,
  resolveBaselinePrefixHitCore,
  resolveScopeMetaPrefixHitCore,
} from "./sync-cache.core";
import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sync-db.adapter";

export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
  const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
  return {
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
      if (row === null) return null;
      const parsed = parseJcs(row.entitiesJson);
      const entities = Array.isArray(parsed) ? parsed.filter(isJcsObject) : [];
      return { ...row.record, entities };
    },
    putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(raw.findScopeMetaCandidates(scopeOrPrefix), scopeOrPrefix)),
    putScopeMeta: (meta: ScopeMetadata): void => raw.putScopeMeta(meta.scope, JSON.stringify(meta)),
    close: () => raw.close(),
  };
}

export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
  const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
  const key =
    masterKey !== undefined && masterKey.length > 0
      ? sha256Hex(buildMasterHmacInputCore(masterKey))
      : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
  return { hmac: (value: string): string => hmacSha256Hex(key, value) };
}

function buildSyncScopeMeta(
  entry: RegistryViewEntry,
  viewId: string,
  principal: string,
  scopeKey: string,
  params: JsonObject,
  crypto: CryptoProvider,
): SyncScopeMeta {
  const policyConfig = compileEntityPolicyConfigCore(entry);
  const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
  const codec = createCodec(policy, { crypto });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
  const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundleSha !== activeBundleSha;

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

function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[], keyCol: string): boolean {
  if (haveToken === undefined) return true;
  const expected = parseHaveAttestation(haveToken);
  const actual = computeAttestation(1, entities, keyCol);
  return verifyHaveAttestation(expected, actual);
}

function saveSyncState(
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
  syncDb.putScopeMeta({ ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) });
  syncDb.putBaseline({ scope: scopeMeta.scope, stateDigest, cas, entities, readEpoch, bundleSha });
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
  if (since === null || prevRecord === null || isStaleBaseline(prevRecord, activeBundleSha) || hasAttestation) return null;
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
  return fast !== null ? { frame: fast, baselinesPut: [], viewSha256: "", pagination: { has_more: false, next_cursor: null } } : null;
}

export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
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
  const hasAttestation = input.haveToken !== undefined;
  const fast = tryUnchangedFastPath(meta, since, prevRecord, input.currWriteSeq, input.activeBundleSha, viewOpts, hasAttestation);
  if (fast !== null) return fast;
  const snapshot = input.loadSnapshot();
  const currState = meta.codec.hashState(1, snapshot.items);
  const cas = String(snapshot.readEpoch);
  const unchanged =
    since !== null
      ? meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas: cas, view: viewOpts, hasAttestation })
      : null;
  if (unchanged !== null) return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
  const prev =
    since !== null && prevUsable && prevRecord !== null
      ? { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry }
      : null;
  const frame = meta.codec.frame({
    scope: meta.scope,
    prev,
    curr: { state: currState, cas, entities: snapshot.items },
    view: viewOpts,
    forceSnapshot: hasAttestation && !haveVerified,
    hasAttestation: hasAttestation && haveVerified,
  });
  const nextScopeMeta: ScopeMetadata = {
    scope: meta.scope,
    command: input.viewId,
    canonical_filters: buildQueryFiltersCore(input.viewId, input.scopeKey, input.params),
    authz_identity: buildAuthzIdentityKeyCore(input.principal, input.scopeKey),
    schema_hash: meta.codec.schemaHash,
    ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
  };
  saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
  const record: CachedBaselineRecord = {
    scope: meta.scope,
    stateDigest: currState,
    cas,
    entities: snapshot.items,
    readEpoch: snapshot.readEpoch,
    bundleSha: input.activeBundleSha,
  };
  return { frame, baselinesPut: [record], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
}

const MAP_VS_CONFLICT: Readonly<Record<string, DiagnosticCode>> = {
  CAS_CONFLICT: "E_STALE_FENCE",
  HIDDEN_TARGET: "E_HIDDEN_TARGET",
  FIELD_MASKED: "E_FIELD_MASKED",
  SCOPE_MISMATCH: "E_SCOPE_DENIED",
};

function resolveWindowVisible(
  meta: SyncScopeMeta,
  tok: ParsedToken,
  targetKey: string,
  fieldsRegistry: FieldsRegistry,
  entities: readonly EntityRecord[] | null,
): boolean | undefined {
  if (tok.viewSig === null || (tok.viewSig.afterKey === undefined && tok.viewSig.cutKey === undefined)) return undefined;
  if (entities === null) return false;
  return meta.codec.checkWindow({ entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
}

function tryAssertVisible(
  policy: CompiledEntityPolicy<EntityRecord>,
  viewSig: ParsedToken["viewSig"],
  opts: {
    readonly targetKey: string;
    readonly requiredFields: readonly string[];
    readonly fieldsRegistry: FieldsRegistry;
    readonly inWindow: boolean | undefined;
  },
): ViewSigError | null {
  try {
    assertVisible(policy, viewSig, opts);
    return null;
  } catch (err) {
    return err instanceof ViewSigError ? err : new ViewSigError("HIDDEN_TARGET", String(err));
  }
}

function buildDivergenceResult(
  meta: SyncScopeMeta,
  tok: ParsedToken,
  scopeMeta: ScopeMetadata,
  entry: RegistryViewEntry,
  fieldsRegistry: FieldsRegistry,
  prevRecord: CachedBaselineRecord | null,
  currItems: readonly JsonObject[],
  currState: string,
  currentCas: string,
  activeBundleSha: string,
  syncDb: SyncDbHandle,
  code: DiagnosticCode,
  message: string,
): EmitPreFlightResult {
  const prev =
    prevRecord !== null && !isStaleBaseline(prevRecord, activeBundleSha) && tok.viewSig !== null
      ? { state: tok.state, cas: tok.cas, entities: prevRecord.entities, viewSig: tok.viewSig, fieldsRegistry }
      : null;
  const view: ViewOptions = {
    format: "compact",
    fields: mergeFenceFieldsCore(scopeMeta.known_fields?.[tok.state], entry.fence_cols),
    fieldsRegistry,
  };
  const divFrame = meta.codec.frame({
    scope: scopeMeta.scope,
    prev,
    curr: { state: currState, cas: currentCas, entities: currItems },
    view,
    forceSnapshot: false,
    hasAttestation: false,
  });
  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, Number(currentCas), activeBundleSha);
  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
}

export async function checkEmitIfState(
  tok: ParsedToken,
  scopeMeta: ScopeMetadata,
  entry: RegistryViewEntry,
  principal: string,
  scopeKey: string,
  params: JsonObject,
  crypto: CryptoProvider,
  targetKey: string,
  requiredFields: readonly string[],
  currentCas: string,
  activeBundleSha: string,
  syncDb: SyncDbHandle,
  loadSnapshot: () => SyncSnapshotPayload,
): Promise<EmitPreFlightResult> {
  const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, params, crypto);
  await assertScopeCompatible({
    tokenScope: tok.scope,
    defaultReadScope: meta.scope,
    expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
    expectedSchemaHash: meta.codec.schemaHash,
    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
  });
  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
  const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
  if (tok.cas === currentCas) {
    const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, prevRecord?.entities ?? null);
    assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
    return { ok: true, scopeKey, scopeMeta };
  }
  const snap = loadSnapshot();
  const currState = meta.codec.hashState(1, snap.items);
  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
  const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
  if (currState === tok.state && visErr === null) return { ok: true, scopeKey, scopeMeta };
  const code = visErr !== null ? (MAP_VS_CONFLICT[visErr.code] ?? "E_STALE_FENCE") : "E_STALE_FENCE";
  const message = visErr !== null ? visErr.message : `fenced state drifted from ${tok.cas} to ${currentCas}`;
  return buildDivergenceResult(
    meta,
    tok,
    scopeMeta,
    entry,
    fieldsRegistry,
    prevRecord,
    snap.items,
    currState,
    currentCas,
    activeBundleSha,
    syncDb,
    code,
    message,
  );
}
