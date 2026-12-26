import { DiagCode, type InstanceConfig, createCapcliError, objectValues } from "@capcli/protocol";
import type { EngineHandleOptions, EngineRegistry, VaultScanResult, WorkerRunOptions } from "./driver.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

/**
 * Kernel execution context: config + registry + worker options + injected
 * peer seams. The kernel holds no vault material and runs no view SQL:
 * literal secret scanning is io-server's vault.scan, SQL views are
 * sql-view-server's, both injected by the embedding process.
 */
export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => EngineRegistry | null;
  readonly workerOpts: () => WorkerRunOptions;
  readonly options: EngineHandleOptions;
  /** True when literal vault scanning is mandatory (registry declares vault refs, or forced). */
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

/**
 * Scan text for literal vault secrets via io-server. Fail-closed: when
 * scanning is required and no callback is wired (or the callback faults),
 * this throws E_SECRET_LEAK instead of letting unscanned text persist.
 * When scanning is not required and no callback exists, returns clean.
 */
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

/** Fail-closed gate: refuse to run unscanned when the registry declares vault refs. */
export function assertVaultScanAvailable(exec: ExecutionContext): void {
  if (exec.options.vaultScan === undefined && exec.options.vaultScanSync === undefined && exec.vaultScanRequired()) throw scanUnavailable();
}

/** Throw E_SECRET_LEAK (confidence-tagged for revoke policy) when scan finds a literal. */
export async function assertVaultScanClean(exec: ExecutionContext, text: string): Promise<void> {
  assertLeakFree(await scanVaultText(exec, text));
}

/** Redact literal vault secrets from text via io-server; whole-text redaction when no redacted form returns. */
export async function redactVaultText(exec: ExecutionContext, text: string): Promise<string> {
  const result = await scanVaultText(exec, text);
  if (!result.leaked) return text;
  return result.redacted ?? "[REDACTED]";
}

/** Synchronous fail-closed vault gate for embedded admission (scenario harness). */
export function assertVaultScanCleanSync(exec: ExecutionContext, text: string): void {
  assertLeakFree(scanVaultTextSync(exec, text));
}

/** Synchronous redaction twin of redactVaultText. */
export function redactVaultTextSync(exec: ExecutionContext, text: string): string {
  const result = scanVaultTextSync(exec, text);
  if (!result.leaked) return text;
  return result.redacted ?? "[REDACTED]";
}
