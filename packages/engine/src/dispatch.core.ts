import {
  type CellMode,
  type Culprit,
  type DiagnosticCode,
  type Effect,
  type JcsValue,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  type SimulateTurnInput,
  type SystemLimits,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  UnimplementedError,
  type ViewDefinition,
} from "@capcli/protocol";
import type { AdmissionContext, ClaimedTurnContext, RawAdmissionRows, RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import type { CellRow, JournalRow, SignalRow } from "./store.types";

export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
  throw new UnimplementedError("dispatch.computeLeaseExpiry");
}

export function assertCellTurnBudgetCore(_attempts: number, _maxAttempts: number): void {
  throw new UnimplementedError("dispatch.assertTurnBudget");
}

export function deriveRequiredRightCore(_target: string): string {
  throw new UnimplementedError("dispatch.deriveRequiredRight");
}

export function assertAdmissionQueueSpaceCore(_queueFull: boolean): void {
  throw new UnimplementedError("dispatch.assertAdmissionQueueSpace");
}

export function assertAdmissionTurnCeilingCore(_corrTurnCount: number, _turnBudgetCeiling: number | null): void {
  throw new UnimplementedError("dispatch.assertAdmissionTurnCeiling");
}

export function buildAdmissionContextCore(
  _instanceEnv: RuntimeEnv,
  _target: string,
  _payload: JcsValue,
  _registry: RegistryJson | null,
  _raw: RawAdmissionRows,
): AdmissionContext {
  throw new UnimplementedError("dispatch.buildAdmissionContext");
}

export function buildClaimedTurnContextCore(
  _signal: SignalRow,
  _registry: RegistryJson | null,
  _raw: RawTurnRows,
  _limits: SystemLimits,
): ClaimedTurnContext {
  throw new UnimplementedError("dispatch.buildClaimedTurnContext");
}

export function computeWorkerBatchSizeCore(_maxWorkers: number): number {
  throw new UnimplementedError("dispatch.computeWorkerBatchSize");
}

export function buildTurnInputCore(
  _signal: SignalRow,
  _nowMs: number,
  _ctx: ClaimedTurnContext,
  _prefetchedViews: Readonly<Record<string, TurnViewData>>,
): TurnInputEnvelope {
  throw new UnimplementedError("dispatch.buildTurnInput");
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

export function assertSignalEffectsAllowedCore(_effects: readonly Effect[], _cellMode: CellMode, _requiredRights: readonly string[]): void {
  throw new UnimplementedError("dispatch.assertEffectsAllowed");
}

export function assertPreTurnPermitCore(_ctx: ClaimedTurnContext, _signal: SignalRow, _nowMs: number): void {
  throw new UnimplementedError("dispatch.assertPreTurnPermit");
}

export function extractEffectOutputChecksCore(
  _effects: readonly Effect[],
  _stateSchema: SchemaNode | null,
  _outboundSchemas: Readonly<Record<string, SchemaNode>>,
): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
  throw new UnimplementedError("dispatch.extractEffectOutputChecks");
}

export function planTurnCommitCore(
  _signal: SignalRow,
  _ctx: ClaimedTurnContext,
  _output: TurnOutputEnvelope,
  _redactedInputJson: string,
  _redactedPrefetchedJson: string | null,
  _redactedPreStateJson: string | null,
  _derivedIds: readonly string[],
  _nowMs: number,
  _durationMs: number,
  _dedupTtlMs: number,
): TurnCommitPlan {
  throw new UnimplementedError("dispatch.planTurnCommit");
}

export function planTurnFaultCore(
  _signal: SignalRow,
  _errorCode: DiagnosticCode,
  _culprit: Culprit,
  _reason: string,
  _nowMs: number,
  _durationMs: number,
): TurnFaultPlan {
  throw new UnimplementedError("dispatch.planTurnFault");
}

export function buildDeniedJournalCore(
  _target: string,
  _scopeKey: string,
  _permitId: string,
  _corrId: string,
  _signalId: string,
  _errorCode: DiagnosticCode,
  _inputJson: string,
  _auditMetaJson: string | null,
  _nowMs: number,
): Omit<JournalRow, "seq"> {
  throw new UnimplementedError("dispatch.buildDeniedJournal");
}

export function buildFenceViewDefCore(_viewId: string, _sql: string, _registry: RegistryJson | null): ViewDefinition {
  throw new UnimplementedError("dispatch.buildFenceViewDef");
}

export function resolveDryRunMessageMetaCore(
  _registry: RegistryJson | null,
  _target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  throw new UnimplementedError("dispatch.resolveDryRunMessageMeta");
}

export function buildSyntheticDryRunSignalCore(_input: SimulateTurnInput, _cellSchemaVer: number, _nowMs: number): SignalRow {
  throw new UnimplementedError("dispatch.buildSyntheticDryRunSignal");
}

export function buildDryRunTurnContextCore(
  _signal: SignalRow,
  _registry: RegistryJson | null,
  _raw: RawTurnRows,
  _preStateOverride: JcsValue | null | undefined,
  _limits: SystemLimits,
): ClaimedTurnContext {
  throw new UnimplementedError("dispatch.buildDryRunTurnContext");
}

export function evaluateDryRunWouldDenyCore(
  _input: SimulateTurnInput,
  _adm: AdmissionContext,
  _turnCtx: ClaimedTurnContext,
  _rawCell: CellRow | null,
  _fenceMatch: boolean,
  _nowMs: number,
): readonly DiagnosticCode[] {
  throw new UnimplementedError("dispatch.evaluateDryRunWouldDeny");
}

export function assertAllSettledCore(settled: readonly PromiseSettledResult<unknown>[], label: string): void {
  const reasons = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
}
