import { readFileSync } from "node:fs";
import { newUuidAdapter, nowMsAdapter, stderrLogAdapter } from "@capcli/engine";
import { DyffrDomainError, type DyffrErrorDetails, ViewSigError } from "@dyffr/contracts";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { resolveMirrorUriCore } from "./surface-policy.core";

export function extractErrorInfoAdapter(error: Error): {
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
    void tick(nowMsAdapter())
      .catch((err) => {
        const info = extractErrorInfoAdapter(err);
        onError(info.err, info.message, info.isViewSig, info.dyffrError);
      })
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
  return () => clearInterval(timer);
}

export function newTraceIdAdapter(): string {
  return newUuidAdapter();
}

export function nowMsCliAdapter(): number {
  return nowMsAdapter();
}

export function readEnvVarAdapter(name: string): string | undefined {
  return process.env[name];
}

export function readEnvMapAdapter(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function readHostUidAdapter(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

export function readPipedStdinSyncAdapter(): string | null {
  if (process.stdin.isTTY) return null;
  return readFileSync(0, "utf8").trimEnd() || null;
}

export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () => void {
  let fired = false;
  const handler = (): void => {
    if (fired) return;
    fired = true;
    void onSignal().catch((err) => {
      writeStderrJsonLogAdapter("shutdown_error", { error: err instanceof Error ? err.message : String(err) });
    });
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

export function writeStderrJsonLogAdapter(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  stderrLogAdapter(event, { ts: nowMsAdapter(), ...fields });
}

export function resolveWorkspaceMirrorAdapter(workspaceDir: string, explicitMirror?: string): string | undefined {
  return resolveMirrorUriCore(
    explicitMirror,
    readEnvVarAdapter("CAPCLI_MIRROR"),
    readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`),
  );
}

export function scheduleAfterReplyAdapter(fn: () => Promise<void> | void): void {
  setImmediate(() => {
    Promise.resolve()
      .then(fn)
      .catch((err) => {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      });
  });
}
