import {
  type EngineStore,
  type IoOutboxRow,
  claimPendingScenarioOutbox,
  markIoOutboxResult,
  settleScenarioOutboxItem,
} from "@capcli/engine";
import { classifyIoResponse } from "@capcli/io-server";
import {
  DiagCode,
  type IoDeliveryMode,
  type IoExecutionResult,
  type IoReply,
  type JcsValue,
  type ScenarioIoFault,
  type ScenarioIoSequenceStep,
  createCapcliError,
} from "@capcli/protocol";
import type { ScenarioHarnessArtifacts } from "./verify.types.js";

export const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

export interface ScenarioMockState {
  readonly defaults: Map<string, JcsValue>;
  readonly queues: Map<string, ScenarioIoSequenceStep[]>;
  readonly faults: Map<string, ScenarioIoFault>;
}

const ioFailureReply = (errorCode: string, httpStatus: number | undefined, ioId: string): IoReply => ({
  ok: false,
  error_code: errorCode,
  ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
  io_id: ioId,
});

const generationOfRow = (row: IoOutboxRow): { readonly attempts: number; readonly leased_until: number } => {
  if (row.leased_until === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `io_outbox ${row.id} settle requires a claimed lease generation; leased_until is null`,
      culprit: "engine",
    });
  return { attempts: row.attempts, leased_until: row.leased_until };
};

const settleFaultRow = (store: EngineStore, row: IoOutboxRow, fault: ScenarioIoFault, clock: number): void => {
  const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
  if (ambiguous) {
    settleScenarioOutboxItem(store, row.id, "ambiguous", null, clock);
    return;
  }
  markIoOutboxResult(
    store,
    row.id,
    {
      status: "failed",
      error_code: DiagCode.E_IO_UPSTREAM,
      ...(fault.status !== undefined ? { http_status: fault.status } : {}),
      reply_payload: ioFailureReply(DiagCode.E_IO_UPSTREAM, fault.status, row.id),
    },
    clock,
    generationOfRow(row),
  );
};

const resolveMockInput = (
  row: IoOutboxRow,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
): { readonly queued: ScenarioIoSequenceStep | undefined; readonly defBody: JcsValue | undefined } => {
  const key = ioKey(row.resource_id, row.op);
  const queue = mocks.queues.get(key);
  const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
  const defBody = mocks.defaults.has(key) ? mocks.defaults.get(key) : artifacts.resources[row.resource_id]?.operations[row.op]?.sim_mock;
  if (queued === undefined && defBody === undefined) {
    throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `missing mockIo for ${key}`, culprit: "cell" });
  }
  return { queued, defBody };
};

const mockDelivery = (row: IoOutboxRow, artifacts: ScenarioHarnessArtifacts): IoDeliveryMode =>
  artifacts.resources[row.resource_id]?.operations[row.op]?.delivery ?? "idempotent";

const mockRetryAfter = (queued: ScenarioIoSequenceStep | undefined): string | null =>
  queued?.headers?.["retry-after"] ?? queued?.headers?.["Retry-After"] ?? null;

const mockReplyPayload = (base: IoExecutionResult, body: JcsValue | undefined, status: number, rowId: string): IoReply | undefined => {
  if (base.status === "done") {
    return { ok: true, data: body === undefined ? null : body, http_status: status, io_id: rowId };
  }
  if (base.status === "retry" || base.status === "ambiguous") return undefined;
  return ioFailureReply(base.error_code ?? DiagCode.E_IO_UPSTREAM, status, rowId);
};

const settleMockRow = (
  store: EngineStore,
  row: IoOutboxRow,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
): void => {
  let queued: ScenarioIoSequenceStep | undefined;
  let defBody: JcsValue | undefined;
  try {
    ({ queued, defBody } = resolveMockInput(row, artifacts, mocks));
  } catch (err) {
    settleScenarioOutboxItem(store, row.id, "failed", null, clock);
    throw err;
  }
  const status = queued?.status ?? 200;
  const body = queued?.body ?? defBody;
  const base = classifyIoResponse(
    status,
    mockDelivery(row, artifacts),
    clock,
    mockRetryAfter(queued),
    undefined,
    row.attempts,
    artifacts.systemManifest.limits.max_attempts,
  );
  const replyPayload = mockReplyPayload(base, body, status, row.id);
  markIoOutboxResult(
    store,
    row.id,
    { ...base, ...(replyPayload !== undefined ? { reply_payload: replyPayload } : {}) },
    clock,
    generationOfRow(row),
  );
};

export function processScenarioOutbox(
  store: EngineStore,
  hold: ReadonlySet<string>,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
): number {
  let processed = 0;
  for (const row of claimPendingScenarioOutbox(store, hold, clock)) {
    const key = ioKey(row.resource_id, row.op);
    if (hold.has(key)) continue;
    processed += 1;
    const fault = mocks.faults.get(key);
    if (fault !== undefined) settleFaultRow(store, row, fault, clock);
    else settleMockRow(store, row, artifacts, mocks, clock);
  }
  return processed;
}
