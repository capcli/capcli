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
  try {
    await Promise.race([
      Promise.allSettled([...active]),
      new Promise<void>((res) => {
        timer = afterMs(SHUTDOWN_DRAIN_MS, res);
      }),
    ]);
  } finally {
    if (timer !== undefined) timer.cancel();
  }
};
