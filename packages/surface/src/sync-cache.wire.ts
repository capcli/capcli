import { hmacSha256Hex, sha256Hex } from "@capcli/engine";
import {
  type DiagnosticCode,
  type RegistryViewEntry,
  type ViewFenceSpec,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  parseJcs,
  stripUndefined,
} from "@capcli/protocol";
import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec, projectSync } from "@dyffr/codec";
import {
  type CompiledEntityPolicy,
  type CryptoProvider,
  type EntityRecord,
  type FieldsRegistry,
  type JsonObject,
  type ParsedToken,
  type ProtocolVersion,
  type ScopeMetadata,
  ViewSigError,
} from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag, parseToken } from "@dyffr/viewsig";
import { isDefaultViewIdCore } from "./default-views.core";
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
import { mapViewSigCodeCore } from "./error-map.core";
import { readEnvVarAdapter } from "./runtime.adapter";
import {
  buildAuthzIdentityCore,
  buildAuthzIdentityKeyCore,
  buildHmacMessageCore,
  buildMasterHmacInputCore,
  buildQueryFiltersCore,
  buildSyncCacheDdlCore,
  compileEntityPolicyConfigCore,
  mergeFenceFieldsCore,
  mergeKnownFieldsCore,
  parseScopeMetadataCore,
  resolveBaselinePrefixHitCore,
  resolveScopeMetaPrefixHitCore,
} from "./sync-cache.core";
import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sync-db.adapter";

const UNCACHEABLE_FAST_VIEWS = new Set(["caps", "turns"]);

export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
  const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
  return {
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
      if (row === null) return null;
      const entitiesJson = raw.readEntitiesJson(row.scope, row.stateDigest);
      if (entitiesJson === null) return null;
      const parsed = parseJcs(entitiesJson);
      if (!Array.isArray(parsed) || !parsed.every(isJcsObject)) {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt baseline entities_json", "engine");
      }
      return { ...row, entities: parsed };
    },
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(raw.findScopeMetaCandidates(scopeOrPrefix), scopeOrPrefix)),
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      raw.putState(
        meta.scope,
        canonicalizeJcs(stripUndefined(meta)),
        record,
        canonicalizeJcs(record.entities),
        config.maxBaselinesPerScope,
      ),
    close: () => raw.close(),
  };
}

export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
  const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
  const key =
    masterKey !== undefined && masterKey.length > 0
      ? sha256Hex(buildMasterHmacInputCore(masterKey))
      : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
  return { hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, buildHmacMessageCore(value, fieldPath)) };
}

function buildSyncScopeMeta(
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
  syncDb.putState(
    { ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) },
    { scope: scopeMeta.scope, stateDigest, cas, entities, readEpoch, bundleSha },
  );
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
    UNCACHEABLE_FAST_VIEWS.has(meta.viewId) ||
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
  const canSkipUnchanged = prevRecord === null || prevUsable;
  const unchanged =
    since !== null && canSkipUnchanged
      ? meta.codec.tryFrameUnchanged({
          scope: meta.scope,
          since,
          currState,
          currCas: cas,
          view: viewOpts,
          hasAttestation: hasAttestation && haveVerified,
        })
      : null;
  if (unchanged !== null) return { frame: unchanged, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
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
    ...(existingScopeMeta?.issued_views !== undefined ? { issued_views: existingScopeMeta.issued_views } : {}),
  };
  saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
  return { frame, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
}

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
    if (err instanceof ViewSigError) return err;
    throw err;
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
  readEpoch: number,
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
    fields: mergeFenceFieldsCore(
      tok.viewSig?.fieldsTag !== undefined
        ? (decodeFieldsTag(meta.policy.knownPaths, tok.viewSig.fieldsTag, fieldsRegistry) ?? undefined)
        : undefined,
      entry.fence_cols,
    ),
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
  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, readEpoch, activeBundleSha);
  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
}

export async function checkEmitIfState(
  protocolVer: ProtocolVersion,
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
  const meta = buildSyncScopeMeta(protocolVer, entry, scopeMeta.command, principal, scopeKey, params, crypto);
  await assertScopeCompatible({
    tokenScope: tok.scope,
    defaultReadScope: meta.scope,
    expectedWriteScopeFilters: buildQueryFiltersCore(scopeMeta.command, scopeKey, params),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
    expectedSchemaHash: meta.codec.schemaHash,
    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
  });
  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
  const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
  const snap = loadSnapshot();
  const currState = meta.codec.hashState(protocolVer, snap.items);
  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
  const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
  const targetVisible = snap.items.some((item) => String(item[entry.key_col] ?? "") === targetKey);
  if (currState.startsWith(tok.state) && visErr === null && targetVisible) {
    const window =
      tok.viewSig?.afterKey !== undefined || tok.viewSig?.cutKey !== undefined
        ? {
            ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
            ...(tok.viewSig.afterKey !== undefined ? { after_key: tok.viewSig.afterKey } : {}),
            ...(tok.viewSig.cutKey !== undefined ? { cut_key: tok.viewSig.cutKey } : {}),
          }
        : undefined;
    const viewFence: ViewFenceSpec | undefined =
      snap.resultSha256 !== undefined && !isDefaultViewIdCore(scopeMeta.command)
        ? { view_id: scopeMeta.command, params, expected_result_sha256: snap.resultSha256, ...(window !== undefined ? { window } : {}) }
        : undefined;
    return { ok: true, scopeKey, scopeMeta, ...(viewFence !== undefined ? { viewFence } : {}) };
  }
  const fallbackCode: DiagnosticCode = targetVisible ? "E_STALE_FENCE" : "E_HIDDEN_TARGET";
  const fallbackMessage = targetVisible
    ? `fenced state drifted from ${tok.cas} to ${currentCas}`
    : `target ${targetKey} not visible in fenced view ${scopeMeta.command}`;
  const code = visErr !== null ? mapViewSigCodeCore(visErr.code) : fallbackCode;
  const message = visErr !== null ? visErr.message : fallbackMessage;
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
    snap.readEpoch,
    activeBundleSha,
    syncDb,
    code,
    message,
  );
}
