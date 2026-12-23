import {
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { simulateCellDryRun } from "./dry-run-cell.wire.js";
import { simulateIoDryRun } from "./dry-run-io.wire.js";
import { loadExecutionContext } from "./execution-context.wire.js";

export async function simulateTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  input: SimulateTurnInput,
  limits?: SystemLimits,
): Promise<SimulateTurnResult> {
  const now = input.tsOverride ?? nowMs();
  const exec = loadExecutionContext(store);
  const registry = exec.registry();
  const effectiveLimits = limits ?? exec.registryJson()?.limits ?? DEFAULT_SYSTEM_LIMITS;
  if (input.target.startsWith("io.")) return simulateIoDryRun(store, input, registry, now, exec);
  return simulateCellDryRun({ store, bundleDir, input, now, exec, registry, effectiveLimits });
}
