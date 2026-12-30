import {
  type EngineStore,
  type IoOutboxRow,
  claimPendingScenarioOutbox,
  markIoOutboxResult,
  settleScenarioOutboxItem,
} from "@capcli/engine";
import { classifyMockOutboxSettlement } from "@capcli/io-server";
import {
  DiagCode,
  type IoDeliveryMode,
  type JcsValue,
  type OutboxGeneration,
  type ScenarioIoFault,
  type ScenarioIoSequenceStep,
  createCapcliError,
  optField,
} from "@capcli/protocol";
import type { ScenarioHarnessArtifacts } from "./verify.types.js";

export const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

export interface ScenarioMockState {
  readonly defaults: Map<string, JcsValue>;
  readonly queues: Map<string, ScenarioIoSequenceStep[]>;
  readonly faults: Map<string, ScenarioIoFault>;
}

const generationOfRow = (row: IoOutboxRow): OutboxGeneration => {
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
      ...optField("http_status", fault.status),
      reply_payload: {
        ok: false,
        error_code: DiagCode.E_IO_UPSTREAM,
        ...optField("http_status", fault.status),
        io_id: row.id,
      },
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
  const result = classifyMockOutboxSettlement({
    status: queued?.status ?? 200,
    delivery: mockDelivery(row, artifacts),
    nowMs: clock,
    retryAfterHeader: mockRetryAfter(queued),
    attempts: row.attempts,
    maxAttempts: artifacts.systemManifest.limits.max_attempts,
    body: queued?.body ?? defBody,
    outboxId: row.id,
  });
  markIoOutboxResult(store, row.id, result, clock, generationOfRow(row));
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
