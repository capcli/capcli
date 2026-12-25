import { DiagCode, createCapcliError } from "@capcli/protocol";

/**
 * Explicit verify concurrency limiter. Owned by governance, instantiated by
 * the caller (one per daemon/store context); never attached to the SQLite
 * pool or any store handle.
 */
export interface VerifyGate {
  readonly maxConcurrent: number;
  readonly active: number;
  /** Acquire a slot or throw E_IO_RATE_LIMIT. Returns an idempotent release. */
  readonly acquire: () => () => void;
}

export const MAX_CONCURRENT_VERIFY = 2;

export function createVerifyGate(maxConcurrent: number = MAX_CONCURRENT_VERIFY): VerifyGate {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `verify gate maxConcurrent must be a positive integer (got ${maxConcurrent})`,
      culprit: "caller",
    });
  let active = 0;
  return {
    maxConcurrent,
    get active() {
      return active;
    },
    acquire: () => {
      if (active >= maxConcurrent) {
        throw createCapcliError({
          code: DiagCode.E_IO_RATE_LIMIT,
          remedy: "verify concurrency limit reached; retry shortly",
          culprit: "engine",
        });
      }
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (active > 0) active -= 1;
      };
    },
  };
}

export async function runWithVerifySlot<T>(gate: VerifyGate, fn: () => Promise<T>): Promise<T> {
  const release = gate.acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
