import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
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
  isJsonObject,
  parseJsonValue,
} from "@dyffr/contracts";
import { buildMerkleTrie, computeAttestation, extractRepairSubtree, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import type { CachedBaselineRecord, DyffrHmacConfig, SurfaceSyncDbConfig, SyncScopeMeta } from "./dyffr.types";
import { buildAuthzIdentityCore, buildQueryFiltersCore, compileEntityPolicyConfigCore } from "./sync-cache.core";

export interface SyncViewOptions {
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly format?: "compact" | "json" | "human" | undefined;
}

export interface SyncFrameResult extends FramePayload {
  readonly kind: FrameKind;
  readonly envelope: FrameJsonEnvelope;
  readonly sliceEntities: readonly JsonObject[];
  readonly renderEntities: readonly JsonObject[];
}

interface BaselineRow {
  readonly scope: string;
  readonly state_digest: string;
  readonly cas: string;
  readonly read_epoch: number;
  readonly bundle_sha: string;
  readonly entities_json: string;
}
const BASELINE_COLUMNS: readonly string[] = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
const BASELINE_DDL =
  "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))";

function isBaselineRow(value: unknown): value is BaselineRow {
  if (value === null || typeof value !== "object") return false;
  return BASELINE_COLUMNS.every((col) => col in value);
}

export function openSyncCacheDb(config: SurfaceSyncDbConfig): Database {
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath);
  db.exec(BASELINE_DDL);
  return db;
}

export function resolveDyffrHmac(config: SurfaceSyncDbConfig): DyffrHmacConfig {
  mkdirSync(dirname(config.hmacKeyPath), { recursive: true });
  const key = readFileSync(config.hmacKeyPath, { encoding: "utf8" });
  return { algorithm: "hmac-sha256", key };
}

export function buildSyncCryptoProvider(config: DyffrHmacConfig): CryptoProvider {
  return { hmac: (value: string): string => hmacSha256Hex(config.key, value) };
}

export function buildSyncScopeMeta(entry: RegistryViewEntry, viewId: string, principal: string, scopeKey: string, crypto: CryptoProvider): SyncScopeMeta {
  const policyConfig = compileEntityPolicyConfigCore(entry);
  const policy = bindEntityPolicy(viewId, policyConfig);
  const codec = createCodec(policy, { crypto });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey);
  const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

export function readCachedBaseline(db: Database, scope: string, stateDigest: string): CachedBaselineRecord | null {
  const row = db
    .query("SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
    .get(scope, stateDigest);
  if (!isBaselineRow(row)) return null;
  return {
    scope: row.scope,
    stateDigest: row.state_digest,
    cas: row.cas,
    entities: parseEntities(row.entities_json),
    readEpoch: row.read_epoch,
    bundleSha: row.bundle_sha,
  };
}

function parseEntities(rawJson: string): readonly EntityRecord[] {
  const parsed = parseJsonValue(rawJson);
  if (parsed === null || !Array.isArray(parsed)) return [];
  return parsed.filter(isJsonObject);
}

export function putCachedBaseline(db: Database, record: CachedBaselineRecord): void {
  db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
    record.scope,
    record.stateDigest,
    record.cas,
    record.readEpoch,
    record.bundleSha,
    JSON.stringify(record.entities),
  ]);
}

export function isStaleBaseline(record: CachedBaselineRecord, readEpoch: number, activeBundleSha: string): boolean {
  return record.readEpoch !== readEpoch || record.bundleSha !== activeBundleSha;
}

export interface SyncReadCycleInput {
  readonly store: EngineStoreHandle;
  readonly viewId: string;
  readonly scopeKey: string;
  readonly principal: string;
  readonly crypto: CryptoProvider;
  readonly syncDb: Database;
  readonly readEpoch: number;
  readonly activeBundleSha: string;
  readonly view: SyncViewOptions;
  readonly sinceToken?: string | undefined;
  readonly haveToken?: string | undefined;
}

export interface SyncReadCycleResult {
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

function readCurrentSnapshot(store: EngineStoreHandle, viewId: string, scopeKey: string): { readonly entities: readonly JsonObject[]; readonly readEpoch: number } {
  const sql = isDefaultViewIdCore(viewId) ? getDefaultViewsSqlCore()[viewId] : "";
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

function tryUnchangedFrame(meta: SyncScopeMeta, since: ParsedToken | null, currState: string, currCas: string, view: SyncViewOptions): SyncFrameResult | null {
  if (since === null) return null;
  return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view });
}

function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[]): boolean {
  if (haveToken === undefined) return true;
  const expected = parseHaveAttestation(haveToken);
  const actual = computeAttestation(1, entities, "id");
  return verifyHaveAttestation(expected, actual);
}

function buildPrevInput(since: ParsedToken | null, prevUsable: boolean, prevRecord: CachedBaselineRecord | null, registry: FieldsRegistry): FramePrev | null {
  if (since === null || !prevUsable || prevRecord === null) return null;
  return { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry };
}

export async function runSyncReadCycle(input: SyncReadCycleInput): Promise<SyncReadCycleResult> {
  const entry = loadViewEntry();
  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.crypto);
  const snapshot = readCurrentSnapshot(input.store, input.viewId, input.scopeKey);
  const currState = meta.codec.hashState(1, snapshot.entities);
  const cas = String(snapshot.readEpoch);
  const registry = createFieldsRegistry();
  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
  await checkSinceScope(since, meta.scope, input.principal);
  const unchanged = tryUnchangedFrame(meta, since, currState, cas, input.view);
  if (unchanged !== null) return { frame: unchanged, baselinesPut: [] };
  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.entities);
  const prevRecord = since !== null ? readCachedBaseline(input.syncDb, meta.scope, since.state) : null;
  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.readEpoch, input.activeBundleSha);
  const frame = meta.codec.frame({
    scope: meta.scope,
    prev: buildPrevInput(since, prevUsable, prevRecord, registry),
    curr: { state: currState, cas, entities: snapshot.entities },
    view: { ...input.view, repairPrefix: undefined },
    forceSnapshot: !haveVerified,
    hasAttestation: haveVerified,
  });
  const record: CachedBaselineRecord = {
    scope: meta.scope,
    stateDigest: currState,
    cas,
    entities: snapshot.entities,
    readEpoch: input.readEpoch,
    bundleSha: input.activeBundleSha,
  };
  putCachedBaseline(input.syncDb, record);
  return { frame, baselinesPut: [record] };
}

export function extractRepairFrame(entities: readonly JsonObject[], prefix: string): SyncFrameResult {
  const trie = buildMerkleTrie(1, entities, "id");
  const repair = extractRepairSubtree(trie, prefix);
  const text = repair.entities.map((entity) => JSON.stringify(entity)).join("\n");
  const envelope: FrameJsonEnvelope = { token: null, kind: "snapshot", entities: repair.entities };
  return { kind: "snapshot", token: null, text, json: JSON.stringify(envelope), envelope, sliceEntities: repair.entities, renderEntities: repair.entities };
}

export function checkEmitIfState(ifStateToken: string, expectedScope: string, targetKey: string, requiredFields: readonly string[], currentCas: string): void {
  const tok = parseToken(ifStateToken);
  if (tok.scope !== null && tok.scope !== expectedScope)
    throw new ViewSigFailure("SCOPE_MISMATCH", `scope ${tok.scope} does not match expected scope`);
  if (tok.cas !== currentCas)
    throw new ViewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
  const policy = bindEntityPolicy("capcli", { key: "id" });
  assertVisible(policy, tok.viewSig, { targetKey, requiredFields });
}

export class ViewSigFailure extends Error {
  public readonly code: string;
  public readonly expected: string | undefined;
  public readonly actual: string | undefined;

  public constructor(code: string, message: string, expected?: string, actual?: string) {
    super(message);
    this.code = code;
    this.expected = expected;
    this.actual = actual;
  }
}
