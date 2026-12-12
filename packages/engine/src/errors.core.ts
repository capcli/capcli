import {
  type Effect,
  type JcsValue,
  type TransitionPair,
  type TurnOutputEnvelope,
  UnimplementedError,
  type UpcastOutputEnvelope,
} from "@capcli/protocol";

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

export function extractMutatedStatusCore(_effects: readonly Effect[]): string | null {
  throw new UnimplementedError("dispatch.extractMutatedStatus");
}

export function validateWorkerEgressCore(_bytesLength: number, _ceilingBytes: number): void {
  throw new UnimplementedError("worker.validateEgress");
}

export function parseCellTargetCore(_cellTarget: string): { readonly cellType: string; readonly partitionKey: string } {
  throw new UnimplementedError("store.parseCellTarget");
}

export function decodeTurnOutputCore(_parsed: JcsValue): TurnOutputEnvelope {
  throw new UnimplementedError("worker.decodeTurnOutput");
}

export function decodeUpcastOutputCore(_parsed: JcsValue): UpcastOutputEnvelope {
  throw new UnimplementedError("worker.decodeUpcastOutput");
}
