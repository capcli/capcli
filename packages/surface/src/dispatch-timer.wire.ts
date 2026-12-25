import type { CaughtFailure } from "@capcli/protocol";
import { afterMs, nowMs, readFdText, stdinIsTty, writeStderrText } from "@capcli/runtime";
import { classifySyncError } from "./sync-error.core.js";

/**
 * Interval tick driver. Errors are classified at the sync edge
 * (classifySyncError) before reaching onError; no dyffr shape leaks here.
 */
export function startDispatchInterval<T>(
  tick: (nowMs: number) => Promise<T>,
  intervalMs: number,
  onError: (failure: CaughtFailure) => void,
): () => void {
  let inFlight = false;
  let stopped = false;
  let handle: { readonly cancel: () => void } | null = null;
  const schedule = (): void => {
    handle = afterMs(intervalMs, () => {
      if (stopped) return;
      schedule();
      if (inFlight) return;
      inFlight = true;
      void tick(nowMs())
        .catch((err: unknown) => {
          onError(classifySyncError(err, err instanceof Error ? err.message : String(err)));
        })
        .finally(() => {
          inFlight = false;
        });
    });
  };
  schedule();
  return () => {
    stopped = true;
    handle?.cancel();
  };
}

export function readPipedStdin(): string | null {
  if (stdinIsTty()) return null;
  return readFdText(0).trimEnd() || null;
}

export function scheduleAfterReply(fn: () => Promise<void> | void): void {
  afterMs(0, () => {
    void Promise.resolve()
      .then(fn)
      .catch((err: unknown) => {
        writeStderrText(`${err instanceof Error ? err.message : String(err)}\n`);
      });
  });
}
