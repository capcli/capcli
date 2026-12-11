import { type Culprit, type Diagnostic, type DiagnosticCode, type TransitionPair, UnimplementedError } from "@capcli/protocol";

export function createDiagnosticCore(
  _code: DiagnosticCode,
  _remedy: string,
  _culprit?: Culprit,
  _measured?: number,
  _ceiling?: number,
): Diagnostic {
  throw new UnimplementedError("errors.createDiagnostic");
}

export function assertTxnBudgetCore(_elapsedMs: number, _ceilingMs: number): void {
  throw new UnimplementedError("store.assertTxnBudget");
}

export function assertDiskMarginCore(_freePct: number, _minFreePct: number): void {
  throw new UnimplementedError("store.assertDiskMargin");
}

export function buildCellIndexDdlCore(_cellId: string, _indexes: readonly (string | readonly string[])[]): readonly string[] {
  throw new UnimplementedError("store.buildCellIndexDdl");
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
