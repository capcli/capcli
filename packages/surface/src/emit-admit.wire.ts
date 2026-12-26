import { admitSignal, waitCorrSettled } from "@capcli/engine";
import {
  type AdmissionEmitResult,
  type AuthenticatedPermit,
  DiagCode,
  type JcsValue,
  type SchemaNode,
  type ViewFenceSpec,
  type WaitStatus,
  canonicalizeJcs,
  createCapcliError,
  mapWaitFailure,
} from "@capcli/protocol";
import { newTraceId, nowMs } from "@capcli/runtime";
import { engineOptionsFor } from "./engine-options.wire.js";
import type { SurfaceStore } from "./store.wire.js";
import type { EmitCommandOptions, PermitCommandOptions, SurfaceContext, VerbFailure } from "./surface.types.js";

type EmitAdmitOptions = EmitCommandOptions | PermitCommandOptions;

interface EmitAdmitInput {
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
  /** Wait timeout from the caller-parsed registry; registry parsed once per call. */
  readonly timeoutMs: number;
}

type EmitAdmitResult = AdmissionEmitResult & {
  readonly wait_status?: WaitStatus | undefined;
  readonly error_code?: string | undefined;
  readonly reason?: string | undefined;
  readonly wait_reason?: string | undefined;
  readonly retry_after_ms?: number | undefined;
  readonly lease_expires_at?: number | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly failure?: VerbFailure | undefined;
};

const buildAuditMetaJson = (opts: EmitAdmitOptions, ctx: SurfaceContext, note?: string): string | undefined => {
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

export function projectAdmitData(
  res: EmitAdmitResult,
  extra: { readonly state_modified?: boolean | undefined; readonly gate_id?: string | undefined },
): Record<string, string | number | boolean> {
  return {
    signal_id: res.signal_id,
    corr_id: res.corr_id,
    ...(extra.state_modified !== undefined ? { state_modified: extra.state_modified } : {}),
    ...(extra.gate_id !== undefined ? { gate_id: extra.gate_id } : {}),
    deduplicated: res.deduplicated,
    ...waitFieldsOf(res),
    ...(res.error_code !== undefined ? { error_code: res.error_code } : {}),
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
  };
}

const waitFieldsOf = (res: EmitAdmitResult): Record<string, string | number> => ({
  ...(res.wait_status !== undefined ? { wait_status: res.wait_status } : {}),
  ...(res.wait_reason !== undefined ? { wait_reason: res.wait_reason } : {}),
  ...(res.retry_after_ms !== undefined ? { retry_after_ms: res.retry_after_ms } : {}),
  ...(res.lease_expires_at !== undefined ? { lease_expires_at: res.lease_expires_at } : {}),
  ...(res.next_deliver_at !== undefined ? { next_deliver_at: res.next_deliver_at } : {}),
});

export async function admitAndMaybeWait(
  store: SurfaceStore,
  ctx: SurfaceContext,
  opts: EmitAdmitOptions,
  input: EmitAdmitInput,
): Promise<EmitAdmitResult> {
  if (opts.wait && ctx.endpoint === undefined) {
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: input.offlineMsg, culprit: "caller", nextCommand: "capcli up" });
  }
  const emitted = await admitSignal(
    store,
    {
      target: input.target,
      payload: input.payload,
      schema: input.schema,
      permit_id: input.permitId,
      signal_id: newTraceId(),
      corr_id: input.corrId,
      taint: input.taint,
      require_clean: input.requireClean,
      scope_key: input.scopeKey,
      dedup_key: input.dedupKey,
      precondition: buildPrecondition(input),
      audit_meta_json: buildAuditMetaJson(opts, ctx, input.note),
    },
    nowMs(),
    engineOptionsFor(store, ctx.stateDir),
  );
  const timeoutMs = input.timeoutMs;
  const outcome = opts.wait ? await waitCorrSettled(store, emitted.corr_id, input.scopeKey, timeoutMs) : undefined;
  const projection = outcome !== undefined ? mapWaitFailure(outcome, emitted.signal_id, emitted.corr_id) : {};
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
