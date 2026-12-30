import { type RuntimeEnv, type WorkerSandboxMode, assertRuntimeEnvConfigCore } from "@capcli/protocol";
import { readEnvMap, readEnvVar } from "@capcli/runtime";

export function assertRuntimeEnvConfig(): void {
  assertRuntimeEnvConfigCore(readEnvMap());
}

export function resolveWorkerSandboxMode(configured: WorkerSandboxMode | undefined, env: RuntimeEnv | undefined): WorkerSandboxMode {
  assertRuntimeEnvConfig();
  const envOverride = readEnvVar("CAPCLI_ENV");
  const runtimeEnv = env ?? (envOverride === "prod" || envOverride === "sim" ? envOverride : "dev");
  const base = configured ?? (runtimeEnv === "prod" ? "required" : "cooperative");
  if (readEnvVar("CAPCLI_WORKER_SANDBOX") === "required") return "required";
  return base;
}
