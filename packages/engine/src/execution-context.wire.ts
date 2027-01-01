import type { RegistryJson, VaultScanResponse } from "@capcli/protocol";
import {
  DiagCode,
  type InstanceConfig,
  createCapcliError,
  errorMessageOfCore,
  objectValues,
  vaultLeakDetectedError,
  vaultScanUnavailableError,
} from "@capcli/protocol";
import type { EngineExecDeps, WorkerRunOptions } from "./driver.types.js";

import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";
import { readActiveRegistry, readInstanceConfig } from "./store.wire.js";

export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => RegistryJson | null;
  readonly workerOpts: () => WorkerRunOptions;
  readonly deps: EngineExecDeps;
  readonly vaultScanRequired: () => boolean;
}

export function governanceSnapshotWorkerOpts(store: EngineStore): WorkerRunOptions {
  return loadExecutionContext(store, {
    mode: "governance_snapshot",
    mirror: null,
    vaultScan: null,
    sqlViewQuery: null,
    requireVaultScan: false,
  }).workerOpts();
}

export function loadExecutionContext(store: EngineStore, deps: EngineExecDeps): ExecutionContext {
  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
  const caches = store.caches;
  const loadConfig = (): InstanceConfig => {
    const cached = caches.readConfig();
    if (cached !== null) return cached;
    const loaded = readInstanceConfig(store);
    caches.writeConfig(loaded);
    return loaded;
  };
  return {
    stateDir,
    config: loadConfig,
    registry: () => readActiveRegistry(store),
    workerOpts: () => ({ sandbox: loadConfig().worker?.sandbox, env: loadConfig().env }),
    deps,
    vaultScanRequired: () =>
      deps.requireVaultScan || objectValues(readActiveRegistry(store)?.resources ?? {}).some((resource) => resource.vault_refs.length > 0),
  };
}

const scanFault = (exec: ExecutionContext, err: unknown): VaultScanResponse => {
  if (exec.vaultScanRequired())
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: `vault secret scan failed (confidence=high kind=scan_unavailable): ${errorMessageOfCore(err)}`,
      culprit: "engine",
    });
  return { leaked: false };
};

async function scanVaultText(exec: ExecutionContext, text: string): Promise<VaultScanResponse> {
  const scan = exec.deps.vaultScan;
  if (scan === null) {
    if (exec.vaultScanRequired()) throw vaultScanUnavailableError();
    return { leaked: false };
  }
  try {
    return await scan(text);
  } catch (err) {
    return scanFault(exec, err);
  }
}

export function assertVaultScanAvailable(exec: ExecutionContext): void {
  if (exec.deps.vaultScan === null && exec.vaultScanRequired()) throw vaultScanUnavailableError();
}

export async function assertVaultScanClean(exec: ExecutionContext, text: string): Promise<void> {
  const result = await scanVaultText(exec, text);
  if (result.leaked) throw vaultLeakDetectedError(result.confidence, result.kind);
}

export async function redactVaultText(exec: ExecutionContext, text: string): Promise<string> {
  const result = await scanVaultText(exec, text);
  if (!result.leaked) return text;
  return result.redacted ?? "[REDACTED]";
}
