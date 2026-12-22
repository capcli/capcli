import { createCapcliError } from "@capcli/protocol";
import type { WorkerSandboxModeAdapter } from "./driver.types.js";

export function nowMsAdapter(): number {
  return Date.now();
}

export function parseDateMsAdapter(raw: string): number {
  return Date.parse(raw);
}

export function newUuidAdapter(): string {
  return crypto.randomUUID();
}

export function sleepMsAdapter(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, Math.max(0, ms));
  });
}

export function utf8ByteLengthAdapter(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function stderrLogAdapter(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
}

export function assertRuntimeEnvConfigAdapter(): void {
  const envOverride = process.env["CAPCLI_ENV"];
  if (envOverride !== undefined && !["dev", "sim", "prod"].includes(envOverride))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid CAPCLI_ENV ${JSON.stringify(envOverride)}; valid values: dev|sim|prod`,
      "caller",
    );
  const override = process.env["CAPCLI_WORKER_SANDBOX"];
  if (override !== undefined && override !== "required" && override !== "cooperative")
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid CAPCLI_WORKER_SANDBOX ${JSON.stringify(override)}; valid values: required|cooperative`,
      "caller",
    );
}

export function resolveWorkerSandboxModeAdapter(
  configured: WorkerSandboxModeAdapter | undefined,
  env: "dev" | "sim" | "prod" | undefined,
): WorkerSandboxModeAdapter {
  assertRuntimeEnvConfigAdapter();
  const envOverride = process.env["CAPCLI_ENV"];
  const runtimeEnv = env ?? (envOverride === "prod" || envOverride === "sim" ? envOverride : "dev");
  const base = configured ?? (runtimeEnv === "prod" ? "required" : "cooperative");
  if (process.env["CAPCLI_WORKER_SANDBOX"] === "required") return "required";
  return base;
}
