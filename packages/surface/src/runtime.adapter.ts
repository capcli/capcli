import { readFileSync } from "node:fs";
import { extractErrorInfoSurface, newTraceId, readEnvMap, readEnvVar, readHostUid, registerShutdownHook } from "@capcli/client";
import { nowMs, stderrLog } from "@capcli/engine";
import type { DyffrErrorDetails } from "@dyffr/contracts";

export const extractErrorInfoAdapter = (...args: Parameters<typeof extractErrorInfoSurface>): ReturnType<typeof extractErrorInfoSurface> =>
  extractErrorInfoSurface(...args);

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

export const newTraceIdAdapter = (...args: Parameters<typeof newTraceId>): ReturnType<typeof newTraceId> => newTraceId(...args);

export function nowMsCliAdapter(): number {
  return nowMs();
}

export function sleepMsAdapter(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, Math.max(0, ms));
  });
}

export const readEnvVarAdapter = (...args: Parameters<typeof readEnvVar>): ReturnType<typeof readEnvVar> => readEnvVar(...args);

export const readEnvMapAdapter = (...args: Parameters<typeof readEnvMap>): ReturnType<typeof readEnvMap> => readEnvMap(...args);

export const readHostUidAdapter = (...args: Parameters<typeof readHostUid>): ReturnType<typeof readHostUid> => readHostUid(...args);

export function readPipedStdinSyncAdapter(): string | null {
  if (process.stdin.isTTY) return null;
  return readFileSync(0, "utf8").trimEnd() || null;
}

export const registerShutdownHookAdapter = (...args: Parameters<typeof registerShutdownHook>): ReturnType<typeof registerShutdownHook> =>
  registerShutdownHook(...args);

export function writeStderrJsonLogAdapter(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  stderrLog(event, { ts: nowMs(), ...fields });
}

export function scheduleAfterReplyAdapter(fn: () => Promise<void> | void): void {
  setImmediate(() => {
    void Promise.resolve()
      .then(fn)
      .catch((err) => {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      });
  });
}
