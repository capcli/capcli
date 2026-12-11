import type { Culprit, DiagnosticCode } from "@capcli/protocol";
import type { CellRepairResult, EngineError } from "./driver.types";
import { createEngineErrorCore, reconcileCellIndexesCore, repairQuarantinedCellCore, validateStorePathCore } from "./errors.core";
import type { EngineStoreHandle } from "./store.types";

export function createEngineError(code: DiagnosticCode, remedy: string, culprit?: Culprit): EngineError {
  return createEngineErrorCore(code, remedy, culprit);
}

export function openEngineStore(dbPath: string): EngineStoreHandle {
  return validateStorePathCore(dbPath);
}

export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
): readonly string[] {
  return reconcileCellIndexesCore(store.dbPath, cellId, indexes);
}

export function repairQuarantinedCell(store: EngineStoreHandle, cellTarget: string, dropPoison: boolean): CellRepairResult {
  return repairQuarantinedCellCore(store.dbPath, cellTarget, dropPoison);
}
