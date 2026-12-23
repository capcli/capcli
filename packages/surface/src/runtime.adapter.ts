import { nowMs, readFileSync } from "@capcli/runtime";
import { DyffrDomainError, type DyffrErrorDetails, ViewSigError } from "@dyffr/contracts";

export function extractErrorInfo(error: Error): {
  readonly err: Error | null;
  readonly message: string;
  readonly isViewSig: boolean;
  readonly dyffrError?:
    | {
        readonly code: string;
        readonly retryable: boolean;
        readonly details: DyffrErrorDetails;
      }
    | undefined;
} {
  const message = error.message;
  return {
    err: error,
    message,
    isViewSig: error instanceof ViewSigError,
    dyffrError: error instanceof DyffrDomainError ? { code: error.code, retryable: error.retryable, details: error.details } : undefined,
  };
}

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
