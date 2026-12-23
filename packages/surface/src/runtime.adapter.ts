import { extractErrorInfo } from "@capcli/client";
import { readFileSync } from "@capcli/runtime";
import { nowMs } from "@capcli/runtime";
import type { DyffrErrorDetails } from "@dyffr/contracts";

export function startDispatchIntervalAdapter<T>(
  tick: (nowMs: number) => Promise<T>,
  intervalMs: number,
  onError: (
    err: Error | null,
    message: string,
    isViewSig: boolean,
    dyffrError?: { readonly code: string; readonly retryable: boolean; readonly details: DyffrErrorDetails },
  ) => void,
): () => void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void tick(nowMs())
      .catch((err: Error) => {
        const info = extractErrorInfo(err);
        onError(info.err, info.message, info.isViewSig, info.dyffrError);
      })
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
  return () => clearInterval(timer);
}

export function readPipedStdinSyncAdapter(): string | null {
  if (process.stdin.isTTY) return null;
  return readFileSync(0, "utf8").trimEnd() || null;
}

export function scheduleAfterReplyAdapter(fn: () => Promise<void> | void): void {
  setImmediate(() => {
    void Promise.resolve()
      .then(fn)
      .catch((err: Error) => {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      });
  });
}
