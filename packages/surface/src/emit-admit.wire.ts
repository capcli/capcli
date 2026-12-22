import { admitSignal, readActiveRegistryJson, waitCorrSettled } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type JcsValue,
  type SchemaNode,
  type ViewFenceSpec,
  type WaitStatus,
  canonicalizeJcs,
  createCapcliError,
} from "@capcli/protocol";
import { mapWaitFailureCore } from "./error-map.core.js";
import { newTraceIdAdapter } from "./runtime.adapter.js";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types.js";

export interface EmitAdmitInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly schema: SchemaNode;
  readonly permitId: string;
  readonly taint: AuthenticatedPermit["taint"];
  readonly requireClean: boolean;
  readonly scopeKey: string;
  readonly expectedEpoch?: number | undefined;
  readonly viewFence?: ViewFenceSpec | undefined;
  readonly corrId?: string | undefined;
  readonly dedupKey?: string | undefined;
  readonly note?: string | undefined;
  readonly offlineMsg: string;
}

export interface EmitAdmitResult {
  readonly signal_id: string;
  readonly corr_id: string;
  readonly state_modified: boolean;
  readonly deduplicated: boolean;
  readonly wait_status?: WaitStatus | undefined;
  readonly error_code?: string | undefined;
  readonly reason?: string | undefined;
  readonly wait_reason?: string | undefined;
  readonly retry_after_ms?: number | undefined;
  readonly lease_expires_at?: number | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly failure?: VerbResult["failure"];
}

const buildAuditMetaJson = (opts: VerbCommandOptions, ctx: SurfaceContext, note?: string): string | undefined => {
  const auditObj = {
    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
    ...(ctx.traceId !== undefined && ctx.traceId.length > 0 ? { trace_id: ctx.traceId } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
};

const buildPrecondition = (input: EmitAdmitInput) =>
  input.expectedEpoch !== undefined || input.viewFence !== undefined
    ? {
        ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
        ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
      }
    : undefined;

export const waitFieldsOf = (res: EmitAdmitResult): Record<string, string | number> => ({
  ...(res.wait_status !== undefined ? { wait_status: res.wait_status } : {}),
  ...(res.wait_reason !== undefined ? { wait_reason: res.wait_reason } : {}),
  ...(res.retry_after_ms !== undefined ? { retry_after_ms: res.retry_after_ms } : {}),
  ...(res.lease_expires_at !== undefined ? { lease_expires_at: res.lease_expires_at } : {}),
  ...(res.next_deliver_at !== undefined ? { next_deliver_at: res.next_deliver_at } : {}),
});

export async function admitAndMaybeWait(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  input: EmitAdmitInput,
): Promise<EmitAdmitResult> {
  if (opts.wait && ctx.endpoint === undefined) {
    throw createCapcliError("E_NEEDS_INPUT", input.offlineMsg, "caller", undefined, undefined, "capcli up");
  }
  const emitted = admitSignal(store, {
    target: input.target,
    payload: input.payload,
    schema: input.schema,
    permitId: input.permitId,
    signalId: newTraceIdAdapter(),
    corrId: input.corrId,
    taint: input.taint,
    requireClean: input.requireClean,
    scopeKey: input.scopeKey,
    dedupKey: input.dedupKey,
    precondition: buildPrecondition(input),
    auditMetaJson: buildAuditMetaJson(opts, ctx, input.note),
  });
  const timeoutMs = readActiveRegistryJson(store)?.limits.timeout_ms ?? DEFAULT_SYSTEM_LIMITS.timeout_ms;
  const outcome = opts.wait ? await waitCorrSettled(store, emitted.corr_id, input.scopeKey, timeoutMs) : undefined;
  const projection = outcome !== undefined ? mapWaitFailureCore(outcome, emitted.signal_id, emitted.corr_id) : {};
  return {
    signal_id: emitted.signal_id,
    corr_id: emitted.corr_id,
    state_modified: emitted.state_modified,
    deduplicated: emitted.deduplicated,
    ...(outcome !== undefined ? { wait_status: outcome.status } : {}),
    ...(outcome?.reason !== undefined ? { wait_reason: outcome.reason } : {}),
    ...(outcome?.retry_after_ms !== undefined ? { retry_after_ms: outcome.retry_after_ms } : {}),
    ...(outcome?.lease_expires_at !== undefined ? { lease_expires_at: outcome.lease_expires_at } : {}),
    ...(outcome?.next_deliver_at !== undefined ? { next_deliver_at: outcome.next_deliver_at } : {}),
    ...projection,
  };
}
