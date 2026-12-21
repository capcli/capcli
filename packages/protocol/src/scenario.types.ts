import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types.js";

export interface ScenarioIoSequenceStep<TBody = JcsValue> {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: TBody | undefined;
}

export interface ScenarioIoFault {
  readonly kind: "timeout_post_egress" | "network_error" | "upstream_status";
  readonly status?: number | undefined;
}

export interface ScenarioQueryResult<TRow extends object = JcsObject> {
  readonly items: readonly TRow[];
  readonly pagination: { readonly has_more: boolean; readonly next_cursor: string | null };
  readonly view_sha256: string;
  readonly result_sha256: string;
  readonly read_epoch: number;
}

export interface ScenarioDrainOptions {
  readonly holdIo?: readonly (readonly [string, string])[] | undefined;
}

export interface ScenarioScopeView {
  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
}

export interface ScenarioHarness {
  readonly nowMs: () => number;
  readonly emit: (target: string, payload: JcsValue) => void;
  readonly emitUntrusted: (target: string, payload: JcsValue) => void;
  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
  readonly advanceClockMs: (ms: number) => void;
  readonly mockIo: (resourceId: string, op: string, body: JcsValue) => void;
  readonly mockIoSequence: (resourceId: string, op: string, steps: readonly ScenarioIoSequenceStep[]) => void;
  readonly mockIoFault: (resourceId: string, op: string, fault: ScenarioIoFault) => void;
  readonly reconcileIo: (resourceId: string, op: string, resolution: "ok" | "fail", payload?: JcsValue) => void;
  readonly injectWebhook: (resourceId: string, body: JcsValue) => void;
  readonly assertCell: (cellId: string, partitionKey: string, pred: (state: JcsObject | null) => boolean) => void;
  readonly assertDenied: (fn: () => void, expectedCode: DiagnosticCode) => void;
  readonly assert: (cond: boolean, message: string) => void;
  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
  readonly asScope: (scopeKey: string, fn: (scope: ScenarioScopeView) => void) => void;
}

export interface ScenarioSpec<THarness = ScenarioHarness> {
  readonly id: string;
  readonly scopeKey: string;
  readonly run: (t: THarness) => Promise<void> | void;
}
