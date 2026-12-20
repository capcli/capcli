import { type IoOutboxRow, claimPendingScenarioOutbox, settleScenarioOutboxItem } from "@capcli/engine";
import {
  type EngineStoreHandle,
  type JcsObject,
  type JcsValue,
  type ScenarioIoFault,
  type ScenarioIoSequenceStep,
  type Taint,
  createCapcliError,
} from "@capcli/protocol";
import type { ScenarioHarnessArtifacts } from "./verify.types";

const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

export interface ScenarioMockState {
  readonly defaults: Map<string, JcsValue>;
  readonly queues: Map<string, ScenarioIoSequenceStep[]>;
  readonly faults: Map<string, ScenarioIoFault>;
}

const settleFaultRow = (
  store: EngineStoreHandle,
  row: IoOutboxRow,
  fault: ScenarioIoFault,
  clock: number,
  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
): void => {
  const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
  settleScenarioOutboxItem(store, row.id, ambiguous ? "ambiguous" : "failed", null, clock);
  if (!ambiguous && row.reply_to.length > 0) {
    const reply: JcsObject = {
      ok: false,
      error_code: "E_IO_UPSTREAM",
      ...(fault.status !== undefined ? { http_status: fault.status } : {}),
      io_id: row.id,
    };
    emitTarget(row.reply_to, reply, "untrusted", row.scope_key);
  }
};

const settleMockRow = (
  store: EngineStoreHandle,
  row: IoOutboxRow,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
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
  const ok = status >= 200 && status < 300;
  settleScenarioOutboxItem(store, row.id, ok ? "done" : "failed", null, clock);
  if (row.reply_to.length > 0) {
    const reply: JcsObject = {
      ok,
      ...(body !== undefined ? { data: body } : {}),
      ...(ok ? {} : { error_code: "E_IO_UPSTREAM" }),
      http_status: status,
      io_id: row.id,
    };
    emitTarget(row.reply_to, reply, "untrusted", row.scope_key);
  }
};

export function processScenarioOutbox(
  store: EngineStoreHandle,
  hold: ReadonlySet<string>,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
): number {
  let processed = 0;
  for (const row of claimPendingScenarioOutbox(store, hold, clock)) {
    const key = ioKey(row.resource_id, row.op);
    if (hold.has(key)) continue;
    processed += 1;
    const fault = mocks.faults.get(key);
    if (fault !== undefined) settleFaultRow(store, row, fault, clock, emitTarget);
    else settleMockRow(store, row, artifacts, mocks, clock, emitTarget);
  }
  return processed;
}
