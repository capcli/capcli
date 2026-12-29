import type { EngineStore } from "@capcli/engine";
import { type JournalRow, admitSignal, readJournalByCorrScoped, waitCorrSettled } from "@capcli/engine";
import type { VerbFailure, VerbResult } from "@capcli/protocol";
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
  parseSignalTarget,
} from "@capcli/protocol";
import { newTraceId, nowMs } from "@capcli/runtime";
import { engineOptionsFor } from "./engine-options.wire.js";

import type { SurfaceContext } from "./surface.types.js";

interface AdmitOptions {
  readonly wait?: boolean | undefined;
  readonly intent?: string | undefined;
  readonly session?: string | undefined;
}

export const admitOptionsOf = (opts: AdmitOptions): AdmitOptions => ({ wait: opts.wait, intent: opts.intent, session: opts.session });

interface AdmitSignalInput {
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
  readonly timeoutMs: number;
}

type AdmitSignalResult = AdmissionEmitResult & {
  readonly commit_seq?: number | undefined;
  readonly state_epoch?: number | undefined;
  readonly wait_status?: WaitStatus | undefined;
  readonly error_code?: string | undefined;
  readonly reason?: string | undefined;
  readonly wait_reason?: string | undefined;
  readonly retry_after_ms?: number | undefined;
  readonly lease_expires_at?: number | undefined;
  readonly next_deliver_at?: number | undefined;
  readonly failure?: VerbFailure | undefined;
};

const buildAuditMetaJson = (opts: AdmitOptions, ctx: SurfaceContext, note?: string): string | undefined => {
  const auditObj = {
    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
    ...(ctx.traceId !== undefined && ctx.traceId.length > 0 ? { trace_id: ctx.traceId } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
};

const buildPrecondition = (input: AdmitSignalInput) =>
  input.expectedEpoch !== undefined || input.viewFence !== undefined
    ? {
        ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
        ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
      }
    : undefined;

function projectAdmitData(
  res: AdmitSignalResult,
  extra: { readonly state_modified?: boolean | undefined; readonly gate_id?: string | undefined },
): Record<string, string | number | boolean> {
  return {
    signal_id: res.signal_id,
    corr_id: res.corr_id,
    ...(extra.state_modified !== undefined ? { state_modified: extra.state_modified } : {}),
    ...(extra.gate_id !== undefined ? { gate_id: extra.gate_id } : {}),
    deduplicated: res.deduplicated,
    ...(res.commit_seq !== undefined ? { commit_seq: res.commit_seq } : {}),
    ...(res.state_epoch !== undefined ? { state_epoch: res.state_epoch } : {}),
    ...waitFieldsOf(res),
    ...(res.error_code !== undefined ? { error_code: res.error_code } : {}),
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
  };
}

const waitFieldsOf = (res: AdmitSignalResult): Record<string, string | number> => ({
  ...(res.wait_status !== undefined ? { wait_status: res.wait_status } : {}),
  ...(res.wait_reason !== undefined ? { wait_reason: res.wait_reason } : {}),
  ...(res.retry_after_ms !== undefined ? { retry_after_ms: res.retry_after_ms } : {}),
  ...(res.lease_expires_at !== undefined ? { lease_expires_at: res.lease_expires_at } : {}),
  ...(res.next_deliver_at !== undefined ? { next_deliver_at: res.next_deliver_at } : {}),
});

const rowTargetsInput = (row: JournalRow, target: string): boolean => {
  if (row.target === target) return true;
  try {
    const input = parseSignalTarget(target);
    const journal = parseSignalTarget(row.target);
    return (
      input.kind === "cell" &&
      journal.kind === "cell" &&
      input.cellId === journal.cellId &&
      input.msgName === journal.msgName &&
      (input.partitionKey === undefined || input.partitionKey === row.partition_key)
    );
  } catch {
    return false;
  }
};

const settledCommitRow = (rows: readonly JournalRow[], target: string): JournalRow | undefined => {
  const committed = rows.filter((row) => row.outcome === "committed" && row.commit_seq !== null);
  const matching = committed.filter((row) => rowTargetsInput(row, target));
  const pool = matching.length > 0 ? matching : committed;
  return pool.reduce<JournalRow | undefined>(
    (best, row) => (best === undefined || (row.commit_seq ?? 0) > (best.commit_seq ?? 0) ? row : best),
    undefined,
  );
};

const settledCommitFields = (
  store: EngineStore,
  input: AdmitSignalInput,
  emitted: { readonly corr_id: string; readonly deduplicated: boolean },
  waitStatus: WaitStatus | undefined,
): { readonly commit_seq?: number; readonly state_epoch?: number } => {
  if (waitStatus !== "settled" || emitted.deduplicated) return {};
  const row = settledCommitRow(readJournalByCorrScoped(store, emitted.corr_id, input.scopeKey), input.target);
  return row?.commit_seq === null || row?.commit_seq === undefined ? {} : { commit_seq: row.commit_seq, state_epoch: row.state_epoch };
};

async function admitAndMaybeWait(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: AdmitOptions,
  input: AdmitSignalInput,
): Promise<AdmitSignalResult> {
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
    engineOptionsFor(store, ctx.stateDir, ctx.supervisor, ctx.mirror),
  );
  const timeoutMs = input.timeoutMs;
  const outcome = opts.wait ? await waitCorrSettled(store, emitted.corr_id, input.scopeKey, timeoutMs) : undefined;
  const projection = outcome !== undefined ? mapWaitFailure(outcome, emitted.signal_id, emitted.corr_id) : {};
  const commitFields = settledCommitFields(store, input, emitted, outcome?.status);
  return {
    signal_id: emitted.signal_id,
    corr_id: emitted.corr_id,
    state_modified: emitted.state_modified,
    deduplicated: emitted.deduplicated,
    ...commitFields,
    ...(outcome !== undefined ? { wait_status: outcome.status } : {}),
    ...(outcome?.reason !== undefined ? { wait_reason: outcome.reason } : {}),
    ...(outcome?.retry_after_ms !== undefined ? { retry_after_ms: outcome.retry_after_ms } : {}),
    ...(outcome?.lease_expires_at !== undefined ? { lease_expires_at: outcome.lease_expires_at } : {}),
    ...(outcome?.next_deliver_at !== undefined ? { next_deliver_at: outcome.next_deliver_at } : {}),
    ...projection,
  };
}

export async function runAdmitVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: AdmitOptions,
  input: AdmitSignalInput,
  presentation: {
    readonly verb: "emit" | "permit";
    readonly extra: { readonly state_modified?: boolean | undefined; readonly gate_id?: string | undefined };
    readonly nextCommand: string;
    readonly includeStateModified?: boolean | undefined;
  },
): Promise<VerbResult> {
  const res = await admitAndMaybeWait(store, ctx, opts, input);
  const base = {
    verb: presentation.verb,
    stateModified: res.state_modified,
    data: projectAdmitData(res, {
      ...presentation.extra,
      ...(presentation.includeStateModified === true ? { state_modified: res.state_modified } : {}),
    }),
    nextCommand: res.failure?.nextCommand ?? presentation.nextCommand,
  };
  return res.failure !== undefined ? { ...base, ok: false, failure: res.failure } : { ...base, ok: true };
}
