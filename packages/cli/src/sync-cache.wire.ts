import { type EngineStoreHandle, executeViewQuery } from "@capcli/engine";
import type { RegistryViewEntry } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/sdk";
import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import {
  type CryptoProvider,
  type FieldsRegistry,
  type JsonObject,
  type ParsedToken,
  ViewSigError,
  isJsonObject,
  parseJsonValue,
} from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import type {
  CachedBaselineRecord,
  DyffrHmacConfig,
  FramePrev,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncFrameResult,
  SyncReadCycleInput,
  SyncReadCycleResult,
  SyncScopeMeta,
  SyncViewOptions,
} from "./dyffr.types";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { openRawSyncCacheDbAdapter, resolveDyffrHmacKeyAdapter } from "./sqlite.adapter";
import { readEnvVarAdapter } from "./stdio.adapter";
import {
  assertSafeViewIdCore,
  buildAuthzIdentityCore,
  buildQueryFiltersCore,
  buildSyncCacheDdlCore,
  compileEntityPolicyConfigCore,
  decodeBaselineRowCore,
  encodeBaselineRowCore,
  resolveViewVolatileColsCore,
} from "./sync-cache.core";

export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
  const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
  return {
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = raw.getRow(scope, stateDigest);
      const parsed = row !== null ? parseJsonValue(row.entities_json) : null;
      const entities = parsed !== null && Array.isArray(parsed) ? parsed.filter(isJsonObject) : [];
      return decodeBaselineRowCore(row, entities);
    },
    putBaseline: (record: CachedBaselineRecord): void => raw.putRow(encodeBaselineRowCore(record), config.maxBaselinesPerScope),
    close: () => raw.close(),
  };
}

export function resolveDyffrHmac(config: SurfaceSyncDbConfig): DyffrHmacConfig {
  return { algorithm: "hmac-sha256", key: resolveDyffrHmacKeyAdapter(config.hmacKeyPath, readEnvVarAdapter("CAPCLI_MASTER_KEY")) };
}

export function buildSyncCryptoProvider(config: DyffrHmacConfig): CryptoProvider {
  return { hmac: (value: string): string => hmacSha256Hex(config.key, value) };
}

function buildSyncScopeMeta(
  entry: RegistryViewEntry,
  viewId: string,
  principal: string,
  scopeKey: string,
  crypto: CryptoProvider,
): SyncScopeMeta {
  const policyConfig = compileEntityPolicyConfigCore(entry);
  const policy = bindEntityPolicy(viewId, policyConfig);
  const codec = createCodec(policy, { crypto });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey);
  const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

function isStaleBaseline(record: CachedBaselineRecord, readEpoch: number, activeBundleSha: string): boolean {
  return record.readEpoch !== readEpoch || record.bundleSha !== activeBundleSha;
}

function readCurrentSnapshot(
  store: EngineStoreHandle,
  workspaceDir: string,
  viewId: string,
  scopeKey: string,
  entry: RegistryViewEntry,
  params: JsonObject,
  afterKey: string | undefined,
): { readonly entities: readonly JsonObject[]; readonly readEpoch: number } {
  const safeId = assertSafeViewIdCore(viewId);
  const sql = isDefaultViewIdCore(safeId)
    ? getDefaultViewsSqlCore()[safeId]
    : (readOptionalTextFileAdapter(`${workspaceDir}/views/${safeId}.sql`) ?? "");
  const def = {
    id: safeId,
    sql,
    keyCol: entry.key_col,
    keyCell: entry.key_cell,
    priorityCol: entry.priority_col,
    optionalParams: entry.optional_params,
    fenceCols: entry.fence_cols,
    volatileCols: resolveViewVolatileColsCore(entry.columns),
  };
  const res = executeViewQuery(store, def, { scopeKey, params, afterKey });
  return { entities: res.items, readEpoch: res.read_epoch };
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
): SyncFrameResult | null {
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
  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.crypto);
  const snapshot = readCurrentSnapshot(
    input.store,
    input.workspaceDir,
    input.viewId,
    input.scopeKey,
    entry,
    input.params,
    input.view.after,
  );
  const currState = meta.codec.hashState(1, snapshot.entities);
  const cas = String(snapshot.readEpoch);
  const registry = createFieldsRegistry();
  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
  await checkSinceScope(since, meta.scope, input.principal);
  const unchanged = tryUnchangedFrame(meta, since, currState, cas, input.view);
  if (unchanged !== null) return { frame: unchanged, baselinesPut: [] };
  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.entities, entry.key_col);
  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
  const frame = meta.codec.frame({
    scope: meta.scope,
    prev: buildPrevInput(since, prevUsable, prevRecord, registry),
    curr: { state: currState, cas, entities: snapshot.entities },
    view: input.view,
    forceSnapshot: !haveVerified,
    hasAttestation: haveVerified,
  });
  const record: CachedBaselineRecord = {
    scope: meta.scope,
    stateDigest: currState,
    cas,
    entities: snapshot.entities,
    readEpoch: snapshot.readEpoch,
    bundleSha: input.activeBundleSha,
  };
  input.syncDb.putBaseline(record);
  return { frame, baselinesPut: [record] };
}

export function checkEmitIfState(
  ifStateToken: string,
  viewId: string,
  entry: RegistryViewEntry,
  expectedScope: string,
  targetKey: string,
  requiredFields: readonly string[],
  currentCas: string,
): void {
  const tok = parseToken(ifStateToken);
  if (tok.scope !== null && tok.scope !== expectedScope)
    throw viewSigFailure("SCOPE_MISMATCH", `scope ${tok.scope} does not match expected scope`);
  if (tok.cas !== currentCas)
    throw viewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
  const policy = bindEntityPolicy(viewId, compileEntityPolicyConfigCore(entry));
  assertVisible(policy, tok.viewSig, { targetKey, requiredFields });
}
function viewSigFailure(code: "SCOPE_MISMATCH" | "CAS_CONFLICT", message: string, expected?: string, actual?: string): ViewSigError {
  return new ViewSigError(code, message, { details: { expected, actual } });
}
