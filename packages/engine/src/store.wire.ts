import {
  CapcliDomainError,
  type Culprit,
  DIAGNOSTIC_META,
  type Diagnostic,
  type DiagnosticCode,
  type ExitCode,
  type RuntimeEnv,
} from "@capcli/protocol";
import type { AppliedBundleInput, CellRepairResult } from "./driver.types";
import { buildCellIndexDdlCore, createDiagnosticCore } from "./errors.core";
import {
  assertEnvMatchCore,
  commitAppliedBundleCore,
  readAppliedBundleCore,
  readRuntimeMetaCore,
  repairQuarantinedCellCore,
  validateStorePathCore,
} from "./store.core";
import type { BundleRow, EngineStoreHandle, RuntimeMetaRow } from "./store.types";

export class EngineError extends CapcliDomainError {
  public constructor(exitCode: ExitCode, diagnostic: Diagnostic, message?: string) {
    super("EngineError", exitCode, diagnostic, message);
  }
}

export function createEngineError(code: DiagnosticCode, remedy: string, culprit?: Culprit): EngineError {
  const diag = createDiagnosticCore(code, remedy, culprit);
  return new EngineError(DIAGNOSTIC_META[code][1], diag);
}

export function openEngineStore(dbPath: string): EngineStoreHandle {
  return validateStorePathCore(dbPath);
}

export function reconcileCellIndexes(
  _store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
): readonly string[] {
  return buildCellIndexDdlCore(cellId, indexes);
}

export function repairQuarantinedCell(_store: EngineStoreHandle, cellTarget: string, dropPoison: boolean): CellRepairResult {
  return repairQuarantinedCellCore(cellTarget, dropPoison);
}

export function readRuntimeMeta(_store: EngineStoreHandle): RuntimeMetaRow {
  return readRuntimeMetaCore();
}

export function assertEnvMatch(_store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
  assertEnvMatchCore(requestedEnv);
}

export function readAppliedBundle(_store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  return readAppliedBundleCore(bundleSha);
}

export function commitAppliedBundle(_store: EngineStoreHandle, bundle: AppliedBundleInput, writeSeqDelta?: number): void {
  commitAppliedBundleCore(bundle, writeSeqDelta);
}
