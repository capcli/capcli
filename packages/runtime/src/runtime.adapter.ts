import { DiagCode, createCapcliError } from "@capcli/protocol";

export function nowMs(): number {
  return Date.now();
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, Math.max(0, ms));
  });
}

export function newTraceId(): string {
  return crypto.randomUUID();
}

export function readEnvVar(name: string): string | undefined {
  return process.env[name];
}

export function readEnvMap(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function readEnvVarStrict(name: string, remedy: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${name} is set but empty; ${remedy}`, culprit: "caller" });
  return raw;
}

export function readHostUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

export function registerShutdownHook(onSignal: () => Promise<void>): () => void {
  let fired = false;
  const handler = (): void => {
    if (fired) return;
    fired = true;
    void onSignal().catch((err: Error) => {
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

export function stderrLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
}

export function writeStderrJsonLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  stderrLog(event, { ts: nowMs(), ...fields });
}

export interface TimerHandle {
  readonly cancel: () => void;
}

export function afterMs(ms: number, fn: () => void): TimerHandle {
  const timer = setTimeout(fn, ms);
  return {
    cancel: (): void => {
      clearTimeout(timer);
    },
  };
}
