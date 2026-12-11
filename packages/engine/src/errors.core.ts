import {
  type Culprit,
  type DiagnosticCode,
  type TransitionPair,
  type TurnOutputEnvelope,
  UnimplementedError,
  type UpcastOutputEnvelope,
  type WaitStatus,
} from "@capcli/protocol";
import type { CellRepairResult, EngineError } from "./driver.types";
import type { EngineStoreHandle } from "./store.types";

export function createEngineErrorCore(_code: DiagnosticCode, _remedy: string, _culprit?: Culprit): EngineError {
  throw new UnimplementedError("errors.createEngineError");
}

export function validateStorePathCore(_dbPath: string): EngineStoreHandle {
  throw new UnimplementedError("store.open");
}

export function assertTxnBudgetCore(_elapsedMs: number, _dbPath: string): number {
  throw new UnimplementedError("store.assertTxnBudget");
}

export function reconcileCellIndexesCore(
  _dbPath: string,
  _cellId: string,
  _indexes: readonly (string | readonly string[])[],
): readonly string[] {
  throw new UnimplementedError("store.reconcileCellIndexes");
}

export function validateDeclaredTransitionsCore(
  _preStatus: string | null,
  _nextStatus: string | null,
  _allowed: readonly TransitionPair[],
): void {
  throw new UnimplementedError("dispatch.validateTransitions");
}

export function validateWorkerEgressCore(_bytesLength: number, _ceilingBytes: number): void {
  throw new UnimplementedError("worker.validateEgress");
}

export function spawnCellTurnCore(
  _bundlePath: string,
  _encodedInput: string,
  _timeoutMs: number,
  _maxEgressBytes: number,
): TurnOutputEnvelope {
  throw new UnimplementedError("worker.spawnCellTurn");
}

export function spawnUpcastTurnCore(_bundlePath: string, _encodedInput: string, _timeoutMs: number): UpcastOutputEnvelope {
  throw new UnimplementedError("worker.spawnUpcastTurn");
}

export function assertCorrWaitCore(_dbPath: string, _corrId: string, _timeoutMs: number): WaitStatus {
  throw new UnimplementedError("dispatch.waitCorrSettled");
}

export function repairQuarantinedCellCore(_dbPath: string, _cellTarget: string, _dropPoison: boolean): CellRepairResult {
  throw new UnimplementedError("store.repairCell");
}
