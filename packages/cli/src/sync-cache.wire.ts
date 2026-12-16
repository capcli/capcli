import type { RegistryViewEntry } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/sdk";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { type SyncViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import {
  type CryptoProvider,
  type EntityRecord,
  type FieldsRegistry,
  type FramePayload,
  type JsonObject,
  type ParsedToken,
  type ViewSig,
  ViewSigError,
} from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import type {
  CachedBaselineRecord,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncReadCycleInput,
  SyncReadCycleResult,
  SyncScopeMeta,
} from "./dyffr.types";

interface FramePrev {
  readonly state: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly viewSig: ViewSig | null;
  readonly fieldsRegistry: FieldsRegistry;
}
import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter, sha256TextAdapter } from "./sqlite.adapter";
import { readEnvVarAdapter } from "./stdio.adapter";
import {
  buildAuthzIdentityCore,
  buildMasterHmacInputCore,
  buildQueryFiltersCore,
  buildSyncCacheDdlCore,
  buildWriteScopeFiltersCore,
  compileEntityPolicyConfigCore,
  mergeFenceFieldsCore,
} from "./sync-cache.core";
import { executeWorkspaceView } from "./views.wire";

export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
  const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
  return {
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = raw.getRow(scope, stateDigest);
      if (row === null) return null;
      const parsed = parseJcs(row.entitiesJson);
      const entities = Array.isArray(parsed) ? parsed.filter(isJcsObject) : [];
      return { ...row.record, entities };
    },
    putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
    close: () => raw.close(),
  };
}

export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
  const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
  const key =
    masterKey !== undefined && masterKey.length > 0
      ? sha256TextAdapter(buildMasterHmacInputCore(masterKey))
      : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
  return { algorithm: "hmac-sha256", hmac: (value: string): string => hmacSha256Hex(key, value) };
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
  const policy = bindEntityPolicy(viewId, policyConfig);
  const codec = createCodec(policy, { crypto });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
  const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

function isStaleBaseline(record: CachedBaselineRecord, readEpoch: number, activeBundleSha: string): boolean {
  return record.readEpoch !== readEpoch || record.bundleSha !== activeBundleSha;
}

async function checkSinceScope(since: ParsedToken | null, scope: string, principal: string): Promise<void> {
  if (since === null) return;
  await assertScopeCompatible({
    tokenScope: since.scope,
    defaultReadScope: scope,
    expectedWriteScopeFilters: {},
    expectedAuthzIdentity: principal,
  });
}

function tryUnchangedFrame(
  meta: SyncScopeMeta,
  since: ParsedToken | null,
  currState: string,
  currCas: string,
  view: SyncViewOptions,
): FramePayload | null {
  if (since === null) return null;
  return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view });
}

function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[], keyCol: string): boolean {
  if (haveToken === undefined) return true;
  const expected = parseHaveAttestation(haveToken);
  const actual = computeAttestation(1, entities, keyCol);
  return verifyHaveAttestation(expected, actual);
}

function buildPrevInput(
  since: ParsedToken | null,
  prevUsable: boolean,
  prevRecord: CachedBaselineRecord | null,
  registry: FieldsRegistry,
): FramePrev | null {
  if (since === null || !prevUsable || prevRecord === null) return null;
  return { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry };
}

export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
  const viewOpts: SyncViewOptions = { ...input.view, fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols) };
  const snapshot = executeWorkspaceView(
    input.store,
    input.stateDir,
    input.viewId,
    input.scopeKey,
    input.params,
    entry,
    viewOpts.after,
    input.activeBundleSha.length > 0 ? input.activeBundleSha : null,
  );
  const currState = meta.codec.hashState(1, snapshot.items);
  const cas = String(snapshot.readEpoch);
  const registry = createFieldsRegistry();
  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
  await checkSinceScope(since, meta.scope, input.principal);
  const unchanged = tryUnchangedFrame(meta, since, currState, cas, viewOpts);
  if (unchanged !== null)
    return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
  const frame = meta.codec.frame({
    scope: meta.scope,
    prev: buildPrevInput(since, prevUsable, prevRecord, registry),
    curr: { state: currState, cas, entities: snapshot.items },
    view: viewOpts,
    forceSnapshot: !haveVerified,
    hasAttestation: haveVerified,
  });
  const record: CachedBaselineRecord = {
    scope: meta.scope,
    stateDigest: currState,
    cas,
    entities: snapshot.items,
    readEpoch: snapshot.readEpoch,
    bundleSha: input.activeBundleSha,
  };
  input.syncDb.putBaseline(record);
  return { frame, baselinesPut: [record], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
}

export async function checkEmitIfState(
  tok: ParsedToken,
  viewId: string,
  entry: RegistryViewEntry,
  principal: string,
  scopeKey: string,
  crypto: CryptoProvider,
  targetKey: string,
  requiredFields: readonly string[],
  currentCas: string,
): Promise<void> {
  const meta = buildSyncScopeMeta(entry, viewId, principal, scopeKey, {}, crypto);
  await assertScopeCompatible({
    tokenScope: tok.scope,
    defaultReadScope: meta.scope,
    expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
    expectedAuthzIdentity: principal,
  });
  if (tok.cas !== currentCas)
    throw viewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
  assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields });
}
function viewSigFailure(code: "SCOPE_MISMATCH" | "CAS_CONFLICT", message: string, expected?: string, actual?: string): ViewSigError {
  return new ViewSigError(code, message, { details: { expected, actual } });
}
