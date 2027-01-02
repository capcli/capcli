import type { ViewEnvelope } from "./engine.types.js";
import type { HttpResponseShape } from "./transport.types.js";
import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types.js";

export type ScenarioIoSequenceStep<TBody = JcsValue> = HttpResponseShape<TBody>;

export interface ScenarioIoFault {
  readonly kind: "timeout_post_egress" | "network_error" | "upstream_status";
  readonly status?: number | undefined;
}

export type ScenarioQueryResult<TRow = JcsObject> = Omit<ViewEnvelope, "items" | "stale_snapshot"> & {
  readonly items: readonly TRow[];
};

export interface ScenarioDrainOptions {
  readonly hold_io?: readonly (readonly [string, string])[] | undefined;
}

export interface ScenarioScopeView {
  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
}

export interface ScenarioHarness {
  readonly nowMs: () => number;
  readonly emit: (target: string, payload: JcsValue) => Promise<void>;
  readonly emitUntrusted: (target: string, payload: JcsValue) => Promise<void>;
  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
  readonly advanceClockMs: (ms: number) => void;
  readonly mockIo: (resource_id: string, op: string, body: JcsValue) => void;
  readonly mockIoSequence: (resource_id: string, op: string, steps: readonly ScenarioIoSequenceStep[]) => void;
  readonly mockIoFault: (resource_id: string, op: string, fault: ScenarioIoFault) => void;
  readonly reconcileIo: (resource_id: string, op: string, resolution: "ok" | "fail", payload?: JcsValue) => void;
  readonly injectWebhook: (resource_id: string, body: JcsValue) => Promise<void>;
  readonly assertCell: (cell_id: string, partition_key: string, pred: (state: JcsObject | null) => boolean) => void;
  readonly assertDenied: (fn: () => Promise<void> | void, expectedCode: DiagnosticCode) => Promise<void>;
  readonly assert: (cond: boolean, message: string) => void;
  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
  readonly asScope: (scope_key: string, fn: (scope: ScenarioScopeView) => void) => void;
}

export interface ScenarioSpec<THarness = ScenarioHarness> {
  readonly id: string;
  readonly scope_key: string;
  readonly run: (t: THarness) => Promise<void> | void;
}
