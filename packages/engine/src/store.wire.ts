import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type InstanceConfig,
  type IsolationLevel,
  type RegistryJson,
  type RuntimeEnv,
  type RuntimeMetaRow,
  createCapcliError,
  parseCellRef,
} from "@capcli/protocol";
import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
import { compressBytesMapZstAdapter, detectIsolationLevelAdapter, extractBundleZstAdapter, nowMsAdapter } from "./fs-vault.adapter";
import { readAttentionSnapshotAdapter } from "./sqlite-ops.adapter";
import {
  commitCutoverAtomicAdapter,
  execSqliteDdlAdapter,
  openSqliteDbAdapter,
  readAppliedBundleAdapter,
  readBootPragmasAdapter,
  readPendingUpcastCellsAdapter,
  readPendingUpcastSignalsAdapter,
  readRuntimeMetaAdapter,
  repairQuarantinedCellAdapter,
  seedRuntimeMetaAdapter,
} from "./sqlite-store.adapter";
import {
  assertBootPragmaCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  assertTxnBudgetCore,
  buildCellIndexDdlCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  parseRegistryJsonCore,
  parseRuntimeInstanceConfigCore,
} from "./store.core";

export function openEngineStore(dbPath: string): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const handle = openSqliteDbAdapter(safePath);
  const pragmas = readBootPragmasAdapter(handle);
  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, 1);
  execSqliteDdlAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
  return handle;
}

export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes);
  execSqliteDdlAdapter(store, statements);
  return statements;
}

export function repairQuarantinedCell(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
): CellRepairResult {
  const parsed = parseCellRef(cellTarget);
  if (parsed.partitionKey === undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
  return repairQuarantinedCellAdapter(store, scopeKey, parsed.cellId, parsed.partitionKey, dropPoison);
}

export function parseRegistryJson(rawJson: string): RegistryJson {
  return parseRegistryJsonCore(rawJson);
}

export function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
}

export function readRuntimeMeta(store: EngineStoreHandle): RuntimeMetaRow {
  return readRuntimeMetaAdapter(store);
}

export function initRuntimeMeta(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void {
  seedRuntimeMetaAdapter(store, instanceId, instanceConfigJson);
}

export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMetaAdapter(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundleAdapter(store, meta.active_bundle_sha) : null };
}

export function readInstanceConfig(store: EngineStoreHandle): InstanceConfig {
  return parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
}

export function assertEnvMatch(store: EngineStoreHandle, requestedEnv?: RuntimeEnv): RuntimeEnv {
  return assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
}

export function detectStoreIsolation(dbPath: string): IsolationLevel {
  return detectIsolationLevelAdapter(dbPath);
}

export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  return readAppliedBundleAdapter(store, bundleSha);
}

export function readPendingUpcastCells(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  return readPendingUpcastCellsAdapter(store);
}

export function readPendingUpcastSignals(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  return readPendingUpcastSignalsAdapter(store);
}

export function commitCutoverAtomic(store: EngineStoreHandle, input: CutoverCommitInput): void {
  const start = nowMsAdapter();
  commitCutoverAtomicAdapter(store, input);
  assertTxnBudgetCore(nowMsAdapter() - start, FROZEN_LIMITS.TXN_CEILING_MS);
}

export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundleAdapter(store, bundleSha);
  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`, "engine");
  return extractBundleZstAdapter(bundle.artifacts_zst, destDir);
}

export function compressBundleCells(cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array {
  return compressBytesMapZstAdapter(cellJsFiles);
}

export function readAttentionSnapshot(
  store: EngineStoreHandle,
  scopeKey: string,
): { readonly quarantined: number; readonly dlq: number; readonly ambiguousIo: number; readonly awaitingApproval: number } {
  return readAttentionSnapshotAdapter(store, scopeKey);
}
