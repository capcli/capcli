import { DiagCode, type Semaphore, createCapcliError } from "@capcli/protocol";

export function createSemaphore(max: number): Semaphore {
  if (!Number.isSafeInteger(max) || max < 1)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `semaphore max must be a positive integer, got ${max}`,
      culprit: "caller",
    });
  let active = 0;
  const queue: Array<(releaseSlot: () => void) => void> = [];
  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = queue.shift();
      if (next !== undefined) next(makeRelease());
      else active -= 1;
    };
  };
  const acquire = (): (() => void) => {
    active += 1;
    return makeRelease();
  };
  return {
    get max(): number {
      return max;
    },
    get active(): number {
      return active;
    },
    get waiting(): number {
      return queue.length;
    },
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      const releaseSlot =
        active < max && queue.length === 0
          ? acquire()
          : await new Promise<() => void>((resolveWait) => {
              queue.push(resolveWait);
            });
      try {
        return await fn();
      } finally {
        releaseSlot();
      }
    },
    tryAcquire: (): (() => void) | null => (active < max && queue.length === 0 ? acquire() : null),
  };
}

export function createAsyncLock(): Semaphore {
  return createSemaphore(1);
}
