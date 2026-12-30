import { DiagCode, type IoOutboxQuotaRecord, type OutboxGeneration, createCapcliError } from "@capcli/protocol";
import type { IoHost } from "./driver.types.js";

export async function authorizeOutboxEgress(host: IoHost, outboxId: string): Promise<void> {
  const authorizeOutbox = host.authorizeOutbox;
  if (authorizeOutbox === undefined) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "io host must provide authorizeOutbox; refusing unauthenticated settle or egress",
      culprit: "engine",
      retryable: true,
    });
  }
  const authorization = await authorizeOutbox(outboxId);
  if (authorization.authorized) return;
  if (authorization.error_code === DiagCode.E_PERMIT_REVOKED) {
    throw createCapcliError({
      code: DiagCode.E_PERMIT_REVOKED,
      remedy: "permit revoked; egress and settle refused",
      culprit: "caller",
    });
  }
  throw createCapcliError({
    code: authorization.error_code ?? DiagCode.E_CONTRACT_VIOLATION,
    remedy: "outbox authorization withheld egress; retry after the permit state clears",
    culprit: "engine",
    retryable: true,
  });
}

export function outboxGenerationOf(record: IoOutboxQuotaRecord): OutboxGeneration {
  if (typeof record.row.leased_until !== "number" || !Number.isSafeInteger(record.row.leased_until))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `io_outbox ${record.row.id} settle requires a claimed lease generation; leased_until is null`,
      culprit: "engine",
    });
  return { attempts: record.row.attempts, leased_until: record.row.leased_until };
}

export function settleOnceHost(host: IoHost): IoHost {
  let settled = false;
  return {
    ...host,
    settle: async (outboxId, result, nowMs, generation) => {
      if (settled) return;
      settled = true;
      await host.settle(outboxId, result, nowMs, generation);
    },
  };
}
