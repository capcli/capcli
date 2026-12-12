import { type EngineStoreHandle, executeViewQuery } from "@capcli/engine";
import type { RegistryViewColumn, RegistryViewEntry } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/sdk";
import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
import {
  type CryptoProvider,
  type EntityRecord,
  type FieldsRegistry,
  type FrameJsonEnvelope,
  type FrameKind,
  type FramePayload,
  type JsonObject,
  type ParsedToken,
  type ViewSig,
  ViewSigError,
} from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import type { CachedBaselineRecord, DyffrHmacConfig, SurfaceSyncDbConfig, SyncDbHandle, SyncScopeMeta } from "./dyffr.types";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { openSyncCacheDbAdapter, resolveDyffrHmacKeyAdapter } from "./sqlite.adapter";
import { buildAuthzIdentityCore, buildQueryFiltersCore, compileEntityPolicyConfigCore } from "./sync-cache.core";
export interface SyncViewOptions {
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly format?: "compact" | "json" | "human" | undefined;
  readonly repairPrefix?: string | undefined;
}
interface SyncFrameResult extends FramePayload {
  readonly kind: FrameKind;
  readonly envelope: FrameJsonEnvelope;
  readonly sliceEntities: readonly JsonObject[];
  readonly renderEntities: readonly JsonObject[];
}
export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
  return openSyncCacheDbAdapter(config);
}
export function resolveDyffrHmac(config: SurfaceSyncDbConfig): DyffrHmacConfig {
  return resolveDyffrHmacKeyAdapter(config);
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
interface SyncReadCycleInput {
  readonly store: EngineStoreHandle;
  readonly workspaceDir: string;
  readonly viewId: string;
  readonly scopeKey: string;
  readonly principal: string;
  readonly crypto: CryptoProvider;
  readonly syncDb: SyncDbHandle;
  readonly activeBundleSha: string;
  readonly view: SyncViewOptions;
  readonly sinceToken?: string | undefined;
  readonly haveToken?: string | undefined;
}
interface SyncReadCycleResult {
  readonly frame: SyncFrameResult;
  readonly baselinesPut: readonly CachedBaselineRecord[];
}
interface FramePrev {
  readonly state: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly viewSig: ViewSig | null;
  readonly fieldsRegistry: FieldsRegistry;
}
function loadViewEntry(): RegistryViewEntry {
  const columns: RegistryViewColumn[] = [{ name: "id", type: "string", field_class: "key" }];
  return { key_col: "id", optional_params: [], fence_cols: ["id"], columns };
}
function readCurrentSnapshot(
  store: EngineStoreHandle,
  workspaceDir: string,
  viewId: string,
  scopeKey: string,
): { readonly entities: readonly JsonObject[]; readonly readEpoch: number } {
  const sql = isDefaultViewIdCore(viewId)
    ? getDefaultViewsSqlCore()[viewId]
    : (readOptionalTextFileAdapter(`${workspaceDir}/views/${viewId}.sql`) ?? "");
  const res = executeViewQuery(store, { id: viewId, sql, keyCol: "id", optionalParams: [], fenceCols: [] }, { scopeKey, params: {} });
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
function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[]): boolean {
  if (haveToken === undefined) return true;
  const expected = parseHaveAttestation(haveToken);
  const actual = computeAttestation(1, entities, "id");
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
export async function runSyncReadCycle(input: SyncReadCycleInput): Promise<SyncReadCycleResult> {
  const entry = loadViewEntry();
  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.crypto);
  const snapshot = readCurrentSnapshot(input.store, input.workspaceDir, input.viewId, input.scopeKey);
  const currState = meta.codec.hashState(1, snapshot.entities);
  const cas = String(snapshot.readEpoch);
  const registry = createFieldsRegistry();
  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
  await checkSinceScope(since, meta.scope, input.principal);
  const unchanged = tryUnchangedFrame(meta, since, currState, cas, input.view);
  if (unchanged !== null) return { frame: unchanged, baselinesPut: [] };
  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.entities);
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
  const policy = bindEntityPolicy("capcli", { key: "id" });
  assertVisible(policy, tok.viewSig, { targetKey, requiredFields });
}
function viewSigFailure(code: "SCOPE_MISMATCH" | "CAS_CONFLICT", message: string, expected?: string, actual?: string): ViewSigError {
  return new ViewSigError(code, message, { details: { expected, actual } });
}
