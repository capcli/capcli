import {
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
} from "@capcli/protocol";
import type { IoOutboxQuotaRecord } from "./driver.types";
import { normalizeIoReplyCore } from "./io.core";
import { validateSchemaNodeCore } from "./json-schema.core";
import { markIoOutboxResult } from "./sqlite-outbox.wire";

export function executeIoSimCall(
  store: EngineStoreHandle,
  record: IoOutboxQuotaRecord,
  spec: ResourceSpec,
  opSpec: ResourceOpSpec,
  simMode: SimMode,
  nowMs: number,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): { readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined } {
  if (simMode === "mock" && opSpec.simMock === undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${record.row.op} in mock mode`, "cell");
  const mockData = simMode === "mock" ? opSpec.simMock : undefined;
  if (simMode === "mock") {
    const errs = validateSchemaNodeCore(opSpec.res, mockData ?? null);
    if (errs.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", errs[0] ?? "simMock schema mismatch", "cell");
  }
  const dryRes: IoExecutionResult = {
    status: "done",
    http_status: 200,
    reply_payload: normalizeIoReplyCore(true, mockData, undefined, 200, record.row.id),
  };
  markIoOutboxResult(store, record.row.id, dryRes, nowMs);
  return { result: dryRes, mirror: mirror?.lease };
}
