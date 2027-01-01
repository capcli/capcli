import { DiagCode, createCapcliError, isTxnTimeoutError } from "@capcli/protocol";
import { type OperatorHttpRequest, type OperatorHttpResponse, operatorHttpRequestWithDeps } from "./http-client.adapter.js";
import { acquireExclusiveFileLock } from "./lock.adapter.js";
import { sleepMs } from "./process.adapter.js";
import { collectCappedBytes } from "./stream.adapter.js";

export const operatorHttpRequest = (req: OperatorHttpRequest): Promise<OperatorHttpResponse> =>
  operatorHttpRequestWithDeps(collectCappedBytes, req);

export async function withSqliteRebuildLock<T>(dbPath: string, fn: () => Promise<T> | T): Promise<T> {
  const lockPath = `${dbPath}.rebuild.lock`;
  let backoffMs = 10;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    let handle: ReturnType<typeof acquireExclusiveFileLock>;
    try {
      handle = acquireExclusiveFileLock(lockPath);
    } catch (err) {
      if (!isTxnTimeoutError(err)) throw err;
      await sleepMs(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 200);
      continue;
    }
    try {
      return await fn();
    } finally {
      handle.release();
    }
  }
  throw createCapcliError({
    code: DiagCode.E_TXN_TIMEOUT,
    remedy: `timed out acquiring rebuild lock ${lockPath}`,
    culprit: "engine",
  });
}
