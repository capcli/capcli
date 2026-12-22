import {
  type EndpointBinding,
  type EngineStoreHandle,
  type IoDeliveryMode,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ReconcileIoInput,
  type ResourceSpec,
  type SimMode,
  assertStrictJcs,
  createCapcliError,
  validateSchemaNode,
} from "@capcli/protocol";
import { assertAllSettledCore, computeWorkerBatchSizeCore } from "./dispatch-admission.core.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { executeIoOutboxRecord } from "./io-exec.wire.js";
import { classifyIoResponseCore, normalizeIoReplyCore, resolveOutboxEndpointCore } from "./io.core.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import { claimPendingIoOutboxIds, readIoOutboxItem, reconcileAmbiguousIoRow } from "./sqlite-outbox.wire.js";
import {} from "./store.wire.js";

export async function executeIoOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  spec: ResourceSpec,
  simMode: SimMode,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
  nowMs: number = nowMsAdapter(),
): Promise<IoExecutionResult> {
  return (await executeIoOutboxRecord(store, readIoOutboxItem(store, outboxId, nowMs), binding, spec, simMode, nowMs, mirror)).result;
}

const resolveOutboxTarget = (
  store: EngineStoreHandle,
  outboxId: string,
  resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>,
  simMode: SimMode,
  nowMs: number,
) => {
  const record = readIoOutboxItem(store, outboxId, nowMs);
  return { record, ...resolveOutboxEndpointCore(record, resources, endpoints, simMode) };
};

export async function runIoOutboxTick(
  store: EngineStoreHandle,
  resources: Readonly<Record<string, ResourceSpec>>,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
  nowMs: number = nowMsAdapter(),
): Promise<{ readonly processed: number; readonly mirror?: MirrorLease | undefined }> {
  const config = readInstanceConfig(store);
  const ids = claimPendingIoOutboxIds(store, nowMs, computeWorkerBatchSizeCore(config.max_workers));
  if (mirror === undefined) {
    const settled = await Promise.allSettled(
      ids.map(async (id) => {
        const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode, nowMs);
        return executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs);
      }),
    );
    assertAllSettledCore(settled, "io outbox");
    return { processed: ids.length };
  }
  let lease = mirror.lease;
  for (const id of ids) {
    const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode, nowMs);
    const res = await executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs, {
      config: mirror.config,
      lease,
    });
    if (res.mirror !== undefined) lease = res.mirror;
  }
  return { processed: ids.length, mirror: lease };
}

export function validateResourceSimMocks(spec: ResourceSpec): void {
  for (const [opName, op] of Object.entries(spec.operations)) {
    if (op.simMock === undefined) continue;
    const errors = validateSchemaNode(op.res, op.simMock);
    if (errors.length > 0) {
      throw createCapcliError("E_VERIFY_RESOURCE", `resource ${spec.id}.${opName} simMock: ${errors[0] ?? "schema mismatch"}`, "cell");
    }
  }
}

export function classifyIoResponse(
  status: number,
  delivery: IoDeliveryMode,
  nowMs: number,
  retryAfterHeader: string | null,
): IoExecutionResult {
  return classifyIoResponseCore(status, delivery, nowMs, retryAfterHeader);
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput, nowMs: number = nowMsAdapter()): boolean {
  const normalizedReply =
    input.resolution === "ok"
      ? normalizeIoReplyCore(true, assertStrictJcs(input.payload ?? null), undefined, undefined, input.ioId)
      : normalizeIoReplyCore(false, undefined, input.errorCode ?? "E_IO_UPSTREAM", undefined, input.ioId);
  return reconcileAmbiguousIoRow(store, input, normalizedReply, nowMs);
}
