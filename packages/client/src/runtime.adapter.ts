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

export function createTraceId(): string {
  return crypto.randomUUID();
}

export function nowMsValue(): number {
  return Date.now();
}

export function sleepMsValue(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, Math.max(0, ms));
  });
}

export function readEnvValue(name: string): string | undefined {
  return process.env[name];
}

export function readEnvMapValue(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function readHostUidValue(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

export function registerShutdownHookValue(onSignal: () => Promise<void>): () => void {
  let fired = false;
  const handler = (): void => {
    if (fired) return;
    fired = true;
    void onSignal().catch((err) => {
      process.stderr.write(
        `${JSON.stringify({ event: "shutdown_error", ts: Date.now(), error: err instanceof Error ? err.message : String(err) })}\n`,
      );
    });
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}
