import { type TimerHandle, afterMs } from "@capcli/runtime";
import type { RpcGate } from "./surface.types.js";

const SHUTDOWN_DRAIN_MS = 5_000;

export const createRpcGate = (max: number): RpcGate => {
  let active = 0;
  return {
    tryAcquire: (): (() => void) | null => {
      if (active >= max) return null;
      active += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          active -= 1;
        }
      };
    },
  };
};

export const drainActive = async (active: ReadonlySet<Promise<void>>): Promise<void> => {
  if (active.size === 0) return;
  let timer: TimerHandle | undefined;
  const timeout = new Promise<void>((resolveTimeout) => {
    timer = afterMs(SHUTDOWN_DRAIN_MS, resolveTimeout);
  });
  try {
    await Promise.race([Promise.allSettled([...active]), timeout]);
  } finally {
    timer?.cancel();
  }
};
