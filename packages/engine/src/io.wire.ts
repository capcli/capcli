import { CapcliDomainError, DiagCode, objectEntries } from "@capcli/protocol";
import {
  type EndpointBinding,
  type IoExecutionResult,
  type MirrorLease,
  type ReconcileIoInput,
  type ResourceSpec,
  type SimMode,
  assertStrictJcs,
  createCapcliError,
  validateSchemaNode,
} from "@capcli/protocol";
import { computeWorkerBatchSizeCore } from "./dispatch-shared.core.js";
import type { MirrorBinding } from "./driver.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { executeIoOutboxRecord } from "./io-exec.wire.js";
import { normalizeIoReplyCore, resolveOutboxEndpointCore } from "./io.core.js";
import { claimPendingIoOutboxIds, readIoOutboxItem } from "./outbox.repo.js";
import type { EngineStore } from "./store.types.js";
import { markIoOutboxResult, reconcileAmbiguousIoRow } from "./turn-commit.wire.js";

export async function executeIoOutboxItem(input: {
  readonly store: EngineStore;
  readonly outboxId: string;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly simMode: SimMode;
  readonly mirror?: MirrorBinding | undefined;
  readonly nowMs: number;
}): Promise<IoExecutionResult> {
  const { store, outboxId, binding, spec, simMode, mirror, nowMs } = input;
  return (await executeIoOutboxRecord({ store, record: readIoOutboxItem(store, outboxId, nowMs), binding, spec, simMode, nowMs, mirror }))
    .result;
}

const resolveOutboxTarget = (input: {
  readonly store: EngineStore;
  readonly outboxId: string;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly endpoints: Readonly<Record<string, EndpointBinding>>;
  readonly simMode: SimMode;
  readonly nowMs: number;
}) => {
  const { store, outboxId, resources, endpoints, simMode, nowMs } = input;
  const record = readIoOutboxItem(store, outboxId, nowMs);
  return { record, ...resolveOutboxEndpointCore(record, resources, endpoints, simMode) };
};

const markOutboxRetry = (store: EngineStore, outboxId: string, err: Error, nowMs: number): void => {
  const errorCode = err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM;
  let attempts = 1;
  try {
    attempts = Math.max(1, readIoOutboxItem(store, outboxId, nowMs).row.attempts);
  } catch {
    attempts = 1;
  }
  markIoOutboxResult(
    store,
    outboxId,
    {
      status: "retry",
      error_code: errorCode,
      next_deliver_at: nowMs + Math.min(300_000, 5_000 * 2 ** Math.min(6, attempts - 1)),
      reply_payload: normalizeIoReplyCore(false, undefined, errorCode, undefined, outboxId),
    },
    nowMs,
  );
};

export async function runIoOutboxTick(
  store: EngineStore,
  resources: Readonly<Record<string, ResourceSpec>>,
  nowMs: number,
  mirror?: MirrorBinding,
): Promise<{ readonly processed: number; readonly mirror?: MirrorLease | undefined }> {
  const config = readInstanceConfig(store);
  const ids = claimPendingIoOutboxIds(store, nowMs, computeWorkerBatchSizeCore(config.max_workers));
  const runOne = async (id: string, activeMirror: MirrorBinding | undefined): Promise<MirrorLease | undefined> => {
    try {
      const item = resolveOutboxTarget({ store, outboxId: id, resources, endpoints: config.endpoints, simMode: config.sim.mode, nowMs });
      const res = await executeIoOutboxRecord({
        store,
        record: item.record,
        binding: item.binding,
        spec: item.spec,
        simMode: config.sim.mode,
        nowMs,
        ...(activeMirror !== undefined ? { mirror: activeMirror } : {}),
      });
      return res.mirror;
    } catch (err) {
      markOutboxRetry(store, id, err instanceof Error ? err : new Error(String(err)), nowMs);
      return activeMirror?.lease;
    }
  };
  if (mirror === undefined) {
    await Promise.all(ids.map((id) => runOne(id, undefined)));
    return { processed: ids.length };
  }
  let lease = mirror.lease;
  for (const id of ids) {
    const next = await runOne(id, { config: mirror.config, lease, s3: mirror.s3 });
    if (next !== undefined) lease = next;
  }
  return { processed: ids.length, mirror: lease };
}

export function validateResourceSimMocks(spec: ResourceSpec): void {
  for (const [opName, op] of objectEntries(spec.operations)) {
    if (op.sim_mock === undefined) continue;
    const errors = validateSchemaNode(op.res, op.sim_mock);
    if (errors.length > 0) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_RESOURCE,
        remedy: `resource ${spec.id}.${opName} sim_mock: ${errors[0] ?? "schema mismatch"}`,
        culprit: "cell",
      });
    }
  }
}

export function reconcileAmbiguousIo(store: EngineStore, input: ReconcileIoInput, nowMs: number): boolean {
  const normalizedReply =
    input.resolution === "ok"
      ? normalizeIoReplyCore(true, assertStrictJcs(input.payload ?? null), undefined, undefined, input.io_id)
      : normalizeIoReplyCore(false, undefined, input.error_code ?? DiagCode.E_IO_UPSTREAM, undefined, input.io_id);
  return reconcileAmbiguousIoRow(store, input, normalizedReply, nowMs);
}
