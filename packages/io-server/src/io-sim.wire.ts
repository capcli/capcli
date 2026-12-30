import {
  CapcliDomainError,
  DiagCode,
  type IoExecutionResult,
  type ResourceOpSpec,
  createCapcliError,
  normalizeIoReplyCore,
  validateSchemaNode,
} from "@capcli/protocol";
import type { IoOutboxRecordInput } from "./driver.types.js";
import { authorizeOutboxEgress, outboxGenerationOf } from "./io-authorize.wire.js";

export async function executeIoSimCall(
  input: Omit<IoOutboxRecordInput, "binding"> & { readonly opSpec: ResourceOpSpec },
): Promise<{ readonly result: IoExecutionResult }> {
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
  try {
    await authorizeOutboxEgress(host, record.row.id);
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_PERMIT_REVOKED) throw err;
    const revoked: IoExecutionResult = {
      status: "failed",
      error_code: DiagCode.E_PERMIT_REVOKED,
      reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_PERMIT_REVOKED, undefined, record.row.id),
    };
    await host.settle(record.row.id, revoked, nowMs, outboxGenerationOf(record));
    return { result: revoked };
  }
  const dryRes: IoExecutionResult = {
    status: "done",
    http_status: 200,
    reply_payload: normalizeIoReplyCore(true, mockData, undefined, 200, record.row.id),
  };
  await host.settle(record.row.id, dryRes, nowMs, outboxGenerationOf(record));
  return { result: dryRes };
}
