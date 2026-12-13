import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  type RuntimeEnv,
  type RuntimeMetaRow,
  createCapcliError,
} from "@capcli/contracts";
import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./fs-vault.adapter";
import {
  commitCutoverAtomicAdapter,
  countAffectedCellsAdapter,
  execSqliteDdlAdapter,
  insertPendingApplyAdapter,
  listPendingAppliesAdapter,
  openSqliteDbAdapter,
  readAppliedBundleAdapter,
  readBootPragmasAdapter,
  readPendingUpcastCellsAdapter,
  readPendingUpcastSignalsAdapter,
  readRuntimeMetaAdapter,
  seedRuntimeMetaAdapter,
  repairQuarantinedCellAdapter,
  updatePendingApplyStatusAdapter,
} from "./sqlite-store.adapter";
import {
  assertBootPragmaCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  buildCellIndexDdlCore,
  buildCoreSchemaDdlCore,
  parseCellTargetCore,
  parseRuntimeInstanceConfigCore,
} from "./store.core";

export function openEngineStore(dbPath: string): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const handle = openSqliteDbAdapter(safePath);
  const pragmas = readBootPragmasAdapter(handle);
  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, 1);
  execSqliteDdlAdapter(handle, buildCoreSchemaDdlCore());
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

export function repairQuarantinedCell(store: EngineStoreHandle, cellTarget: string, dropPoison: boolean): CellRepairResult {
  const parsed = parseCellTargetCore(cellTarget);
  return repairQuarantinedCellAdapter(store, parsed.cellType, parsed.partitionKey, dropPoison);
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

export function assertEnvMatch(store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
  const meta = readRuntimeMetaAdapter(store);
  const config = parseRuntimeInstanceConfigCore(meta.instance_config_json);
  assertEnvMatchCore(config.env, requestedEnv);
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
  commitCutoverAtomicAdapter(store, input);
}

export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundleAdapter(store, bundleSha);
  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`, "engine");
  return extractBundleZstAdapter(bundle.artifacts_zst, destDir);
}

export function compressBundleCells(cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array {
  return compressBytesMapZstAdapter(cellJsFiles);
}

export function insertPendingApply(store: EngineStoreHandle, row: PendingApplyRow, maxPending: number): PendingApplyRow {
  return insertPendingApplyAdapter(store, row, maxPending);
}

export function listPendingApplies(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return listPendingAppliesAdapter(store, status);
}

export function updatePendingApplyStatus(store: EngineStoreHandle, pendingId: string, status: "approved" | "rejected"): PendingApplyRow {
  return updatePendingApplyStatusAdapter(store, pendingId, status);
}

export function countAffectedCells(store: EngineStoreHandle, cellIds: readonly string[]): number {
  return countAffectedCellsAdapter(store, cellIds);
}
