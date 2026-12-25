import { DiagCode, type RuntimeEnv, type WorkerSandboxMode, createCapcliError } from "@capcli/protocol";
import { readEnvVar } from "@capcli/runtime";

export function assertRuntimeEnvConfig(): void {
  const envOverride = readEnvVar("CAPCLI_ENV");
  if (envOverride !== undefined && envOverride !== "dev" && envOverride !== "sim" && envOverride !== "prod")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_ENV ${JSON.stringify(envOverride)}; valid values: dev|sim|prod`,
      culprit: "caller",
    });
  const override = readEnvVar("CAPCLI_WORKER_SANDBOX");
  if (override !== undefined && override !== "required" && override !== "cooperative")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_WORKER_SANDBOX ${JSON.stringify(override)}; valid values: required|cooperative`,
      culprit: "caller",
    });
}

export function resolveWorkerSandboxMode(configured: WorkerSandboxMode | undefined, env: RuntimeEnv | undefined): WorkerSandboxMode {
  assertRuntimeEnvConfig();
  const envOverride = readEnvVar("CAPCLI_ENV");
  const runtimeEnv = env ?? (envOverride === "prod" || envOverride === "sim" ? envOverride : "dev");
  const base = configured ?? (runtimeEnv === "prod" ? "required" : "cooperative");
  if (readEnvVar("CAPCLI_WORKER_SANDBOX") === "required") return "required";
  return base;
}
