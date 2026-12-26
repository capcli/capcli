import { DiagCode, type InstanceConfig, createCapcliError, objectValues } from "@capcli/protocol";
import type { EngineHandleOptions, EngineRegistry, VaultScanResult, WorkerRunOptions } from "./driver.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => EngineRegistry | null;
  readonly workerOpts: () => WorkerRunOptions;
  readonly options: EngineHandleOptions;
  readonly vaultScanRequired: () => boolean;
}

export function loadExecutionContext(store: EngineStore, options: EngineHandleOptions = {}): ExecutionContext {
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
    options,
    vaultScanRequired: () =>
      options.requireVaultScan === true ||
      objectValues(readActiveRegistry(store)?.resources ?? {}).some((resource) => resource.vaultRefs.length > 0),
  };
}

const scanUnavailable = (): Error =>
  createCapcliError({
    code: DiagCode.E_SECRET_LEAK,
    remedy:
      "vault secret scan unavailable: active registry declares vault refs but no io-server vault.scan callback is wired; refusing to proceed (fail-closed)",
    culprit: "engine",
  });

const scanFault = (exec: ExecutionContext, err: unknown): VaultScanResult => {
  if (exec.vaultScanRequired())
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: `vault secret scan failed (confidence=high kind=scan_unavailable): ${err instanceof Error ? err.message : String(err)}`,
      culprit: "engine",
    });
  return { leaked: false };
};

const assertLeakFree = (result: VaultScanResult): void => {
  if (result.leaked) {
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: `vault secret detected in payload (confidence=${result.confidence ?? "high"} kind=${result.kind ?? "raw"})`,
      culprit: "cell",
    });
  }
};

function scanVaultTextSync(exec: ExecutionContext, text: string): VaultScanResult {
  const scan = exec.options.vaultScanSync;
  if (scan === undefined) {
    if (exec.vaultScanRequired()) throw scanUnavailable();
    return { leaked: false };
  }
  try {
    return scan(text);
  } catch (err) {
    return scanFault(exec, err);
  }
}

export async function scanVaultText(exec: ExecutionContext, text: string): Promise<VaultScanResult> {
  if (exec.options.vaultScanSync !== undefined) return scanVaultTextSync(exec, text);
  const scan = exec.options.vaultScan;
  if (scan === undefined) {
    if (exec.vaultScanRequired()) throw scanUnavailable();
    return { leaked: false };
  }
  try {
    return await scan(text);
  } catch (err) {
    return scanFault(exec, err);
  }
}

export function assertVaultScanAvailable(exec: ExecutionContext): void {
  if (exec.options.vaultScan === undefined && exec.options.vaultScanSync === undefined && exec.vaultScanRequired()) throw scanUnavailable();
}

export async function assertVaultScanClean(exec: ExecutionContext, text: string): Promise<void> {
  assertLeakFree(await scanVaultText(exec, text));
}

export async function redactVaultText(exec: ExecutionContext, text: string): Promise<string> {
  const result = await scanVaultText(exec, text);
  if (!result.leaked) return text;
  return result.redacted ?? "[REDACTED]";
}

export function assertVaultScanCleanSync(exec: ExecutionContext, text: string): void {
  assertLeakFree(scanVaultTextSync(exec, text));
}

export function redactVaultTextSync(exec: ExecutionContext, text: string): string {
  const result = scanVaultTextSync(exec, text);
  if (!result.leaked) return text;
  return result.redacted ?? "[REDACTED]";
}
