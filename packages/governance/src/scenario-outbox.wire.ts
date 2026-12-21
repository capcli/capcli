import {
  type IoOutboxRow,
  claimPendingScenarioOutbox,
  classifyIoResponse,
  markIoOutboxResult,
  settleScenarioOutboxItem,
} from "@capcli/engine";
import {
  type EngineStoreHandle,
  type JcsValue,
  type ScenarioIoFault,
  type ScenarioIoSequenceStep,
  createCapcliError,
} from "@capcli/protocol";
import type { ScenarioHarnessArtifacts } from "./verify.types";

const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

export interface ScenarioMockState {
  readonly defaults: Map<string, JcsValue>;
  readonly queues: Map<string, ScenarioIoSequenceStep[]>;
  readonly faults: Map<string, ScenarioIoFault>;
}

const settleFaultRow = (store: EngineStoreHandle, row: IoOutboxRow, fault: ScenarioIoFault, clock: number): void => {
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
      error_code: "E_IO_UPSTREAM",
      ...(fault.status !== undefined ? { http_status: fault.status } : {}),
      reply_payload: {
        ok: false,
        error_code: "E_IO_UPSTREAM",
        ...(fault.status !== undefined ? { http_status: fault.status } : {}),
        io_id: row.id,
      },
    },
    clock,
  );
};

const settleMockRow = (
  store: EngineStoreHandle,
  row: IoOutboxRow,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
): void => {
  const key = ioKey(row.resource_id, row.op);
  const queue = mocks.queues.get(key);
  const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
  const defBody = mocks.defaults.has(key) ? mocks.defaults.get(key) : artifacts.resources[row.resource_id]?.operations[row.op]?.simMock;
  if (queued === undefined && defBody === undefined) {
    settleScenarioOutboxItem(store, row.id, "failed", null, clock);
    throw createCapcliError("E_VERIFY_SCENARIO", `missing mockIo for ${key}`, "cell");
  }
  const status = queued?.status ?? 200;
  const body = queued?.body ?? defBody;
  const delivery = artifacts.resources[row.resource_id]?.operations[row.op]?.delivery ?? "idempotent";
  const retryAfter = queued?.headers?.["retry-after"] ?? queued?.headers?.["Retry-After"] ?? null;
  const base = classifyIoResponse(status, delivery, clock, retryAfter);
  const ok = base.status === "done";
  const replyPayload =
    base.status !== "retry" && base.status !== "ambiguous"
      ? {
          ok,
          ...(body !== undefined ? { data: body } : {}),
          ...(base.error_code !== undefined ? { error_code: base.error_code } : {}),
          http_status: status,
          io_id: row.id,
        }
      : undefined;
  markIoOutboxResult(store, row.id, { ...base, ...(replyPayload !== undefined ? { reply_payload: replyPayload } : {}) }, clock);
};

export function processScenarioOutbox(
  store: EngineStoreHandle,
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
