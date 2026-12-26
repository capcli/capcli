import {
  DiagCode,
  type IoExecutionResult,
  type IoOutboxQuotaRecord,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
  validateSchemaNode,
} from "@capcli/protocol";
import type { IoHost } from "./driver.types.js";
import { normalizeIoReplyCore } from "./io.core.js";

export async function executeIoSimCall(input: {
  readonly host: IoHost;
  readonly record: IoOutboxQuotaRecord;
  readonly spec: ResourceSpec;
  readonly opSpec: ResourceOpSpec;
  readonly simMode: SimMode;
  readonly nowMs: number;
}): Promise<{ readonly result: IoExecutionResult }> {
  const { host, record, spec, opSpec, simMode, nowMs } = input;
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
  await host.settle(record.row.id, dryRes, nowMs);
  return { result: dryRes };
}
