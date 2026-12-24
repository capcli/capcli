import {
  DiagCode,
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
  validateSchemaNode,
} from "@capcli/protocol";
import type { IoOutboxQuotaRecord } from "./driver.types.js";
import { normalizeIoReplyCore } from "./io.core.js";
import { markIoOutboxResult } from "./sqlite-outbox.wire.js";

export function executeIoSimCall(input: {
  readonly store: EngineStoreHandle;
  readonly record: IoOutboxQuotaRecord;
  readonly spec: ResourceSpec;
  readonly opSpec: ResourceOpSpec;
  readonly simMode: SimMode;
  readonly nowMs: number;
  readonly mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease } | undefined;
}): { readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined } {
  const { store, record, spec, opSpec, simMode, nowMs, mirror } = input;
  if (simMode === "mock" && opSpec.sim_mock === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `missing sim_mock for ${spec.id}.${record.row.op} in mock mode`,
      culprit: "cell",
    });
  const mockData = simMode === "mock" ? opSpec.sim_mock : undefined;
  if (simMode === "mock") {
    const errs = validateSchemaNode(opSpec.res, mockData ?? null);
    if (errs.length > 0)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: errs[0] ?? "sim_mock schema mismatch", culprit: "cell" });
  }
  const dryRes: IoExecutionResult = {
    status: "done",
    http_status: 200,
    reply_payload: normalizeIoReplyCore(true, mockData, undefined, 200, record.row.id),
  };
  markIoOutboxResult(store, record.row.id, dryRes, nowMs);
  return { result: dryRes, mirror: mirror?.lease };
}
