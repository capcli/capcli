import {
  CapcliDomainError,
  type Culprit,
  DIAGNOSTIC_META,
  type Diagnostic,
  type DiagnosticCode,
  type ExitCode,
  type RuntimeEnv,
  createDiagnostic,
} from "@capcli/protocol";
import type { AppliedBundleInput, CellRepairResult } from "./driver.types";
import { extractBundleZstAdapter } from "./fs-vault.adapter";
import { compressBytesMapZstAdapter } from "./s3.adapter";
import {
  applyUpcastBatchAdapter,
  commitAppliedBundleAdapter,
  countAffectedCellsAdapter,
  execSqliteDdlAdapter,
  insertPendingApplyAdapter,
  listPendingAppliesAdapter,
  openSqliteDbAdapter,
  readAppliedBundleAdapter,
  readBootPragmasAdapter,
  readRuntimeMetaAdapter,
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
import type { BundleRow, EngineStoreHandle, PendingApplyRow, PendingApplyStatus, RuntimeMetaRow } from "./store.types";

export class EngineError extends CapcliDomainError {
  public constructor(exitCode: ExitCode, diagnostic: Diagnostic, message?: string) {
    super("EngineError", exitCode, diagnostic, message);
  }
}

export function createEngineError(code: DiagnosticCode, remedy: string, culprit: Culprit = "engine"): EngineError {
  return new EngineError(DIAGNOSTIC_META[code][1], createDiagnostic(code, remedy, culprit));
}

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

export function assertEnvMatch(store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
  const meta = readRuntimeMetaAdapter(store);
  const config = parseRuntimeInstanceConfigCore(meta.instance_config_json);
  assertEnvMatchCore(config.env, requestedEnv);
}

export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  return readAppliedBundleAdapter(store, bundleSha);
}

export function commitAppliedBundle(store: EngineStoreHandle, bundle: AppliedBundleInput, writeSeqDelta = 1): void {
  commitAppliedBundleAdapter(store, bundle, writeSeqDelta);
}

export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundleAdapter(store, bundleSha);
  if (bundle === null) throw createEngineError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`);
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

export function applyUpcastBatch(store: EngineStoreHandle, cellType: string, upgradedStates: Readonly<Record<string, string>>): void {
  applyUpcastBatchAdapter(store, cellType, upgradedStates);
}
