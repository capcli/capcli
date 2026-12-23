import { DiagCode, createCapcliError } from "@capcli/protocol";
import type { WorkerSandboxModeAdapter } from "./driver.types.js";

export function parseDateMsAdapter(raw: string): number {
  return Date.parse(raw);
}

export function assertRuntimeEnvConfig(): void {
  const envOverride = process.env["CAPCLI_ENV"];
  if (envOverride !== undefined && !["dev", "sim", "prod"].includes(envOverride))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_ENV ${JSON.stringify(envOverride)}; valid values: dev|sim|prod`,
      culprit: "caller",
    });
  const override = process.env["CAPCLI_WORKER_SANDBOX"];
  if (override !== undefined && override !== "required" && override !== "cooperative")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_WORKER_SANDBOX ${JSON.stringify(override)}; valid values: required|cooperative`,
      culprit: "caller",
    });
}

export function resolveWorkerSandboxModeAdapter(
  configured: WorkerSandboxModeAdapter | undefined,
  env: "dev" | "sim" | "prod" | undefined,
): WorkerSandboxModeAdapter {
  assertRuntimeEnvConfig();
  const envOverride = process.env["CAPCLI_ENV"];
  const runtimeEnv = env ?? (envOverride === "prod" || envOverride === "sim" ? envOverride : "dev");
  const base = configured ?? (runtimeEnv === "prod" ? "required" : "cooperative");
  if (process.env["CAPCLI_WORKER_SANDBOX"] === "required") return "required";
  return base;
}
