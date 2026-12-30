import {
  CapcliDomainError,
  DiagCode,
  type EndpointBinding,
  type IoExecutionResult,
  type IoOutboxQuotaRecord,
  type OutboxGeneration,
  type ReconcileIoInput,
  type ResourceSpec,
  type SimMode,
  assertStrictJcs,
  createCapcliError,
  normalizeIoReplyCore,
  objectEntries,
  validateSchemaNode,
} from "@capcli/protocol";
import type { IoHost, IoOutboxRecordInput } from "./driver.types.js";
import { outboxGenerationOf, settleOnceHost } from "./io-authorize.wire.js";
import { executeIoOutboxRecord } from "./io-exec.wire.js";
import { resolveOutboxEndpointCore } from "./io.core.js";

export async function executeIoOutboxItem(input: IoOutboxRecordInput): Promise<IoExecutionResult> {
  return (await executeIoOutboxRecord(input)).result;
}

const markOutboxRetry = async (host: IoHost, record: IoOutboxQuotaRecord, err: Error, nowMs: number): Promise<void> => {
  const errorCode = err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM;
  const attempts = Math.max(1, record.row.attempts);
  const exhausted = attempts >= host.limits().max_attempts;
  await host.settle(
    record.row.id,
    exhausted
      ? {
          status: "failed",
          error_code: errorCode,
          reply_payload: normalizeIoReplyCore(false, undefined, errorCode, undefined, record.row.id),
        }
      : {
          status: "retry",
          error_code: errorCode,
          next_deliver_at: nowMs + Math.min(300_000, 5_000 * 2 ** Math.min(6, attempts - 1)),
          reply_payload: normalizeIoReplyCore(false, undefined, errorCode, undefined, record.row.id),
        },
    nowMs,
    outboxGenerationOf(record),
  );
};

export interface IoOutboxTickInput {
  readonly host: IoHost;
  readonly claim: (limit: number, nowMs: number) => Promise<readonly IoOutboxQuotaRecord[]>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly endpoints: Readonly<Record<string, EndpointBinding>>;
  readonly simMode: SimMode;
  readonly maxWorkers: number;
  readonly nowMs: number;
  readonly sequential?: boolean | undefined;
}

export async function runIoOutboxTick(input: IoOutboxTickInput): Promise<{ readonly processed: number }> {
  const { host, claim, resources, endpoints, simMode, maxWorkers, nowMs } = input;
  const limit = Math.max(1, Math.min(64, Math.trunc(maxWorkers)));
  const records = await claim(limit, nowMs);
  const runOne = async (record: IoOutboxQuotaRecord): Promise<void> => {
    const guarded = settleOnceHost(host);
    try {
      const target = resolveOutboxEndpointCore(record, resources, endpoints, simMode);
      await executeIoOutboxRecord({ host: guarded, record, binding: target.binding, spec: target.spec, simMode, nowMs });
    } catch (err) {
      await markOutboxRetry(guarded, record, err instanceof Error ? err : new Error(String(err)), nowMs);
    }
  };
  if (input.sequential === true) {
    for (const record of records) await runOne(record);
  } else {
    await Promise.all(records.map(runOne));
  }
  return { processed: records.length };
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

export async function reconcileAmbiguousIo(
  host: IoHost & {
    readonly reconcileAmbiguous?:
      | ((input: ReconcileIoInput, reply: ReturnType<typeof normalizeIoReplyCore>, nowMs: number) => Promise<boolean>)
      | undefined;
  },
  input: ReconcileIoInput,
  nowMs: number,
  generation: OutboxGeneration,
): Promise<boolean> {
  const normalizedReply =
    input.resolution === "ok"
      ? normalizeIoReplyCore(true, assertStrictJcs(input.payload ?? null), undefined, undefined, input.io_id)
      : normalizeIoReplyCore(false, undefined, input.error_code ?? DiagCode.E_IO_UPSTREAM, undefined, input.io_id);
  if (host.reconcileAmbiguous !== undefined) return host.reconcileAmbiguous(input, normalizedReply, nowMs);
  await settleOnceHost(host).settle(
    input.io_id,
    input.resolution === "ok"
      ? { status: "done", reply_payload: normalizedReply }
      : { status: "failed", error_code: input.error_code ?? DiagCode.E_IO_UPSTREAM, reply_payload: normalizedReply },
    nowMs,
    generation,
  );
  return true;
}
