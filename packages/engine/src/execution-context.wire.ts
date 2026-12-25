import { type InstanceConfig, type VaultRef, objectValues } from "@capcli/protocol";
import type { EngineRegistry, WorkerRunOptions } from "./driver.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";
import { resolveAllVaultLiterals, resolveVaultSecrets } from "./vault.wire.js";

export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => EngineRegistry | null;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly vaultLiterals: (refs: readonly VaultRef[]) => readonly string[];
  readonly allVaultLiterals: () => readonly string[];
  readonly workerOpts: () => WorkerRunOptions;
}

export function loadExecutionContext(store: EngineStore): ExecutionContext {
  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
  const caches = store.caches;
  const loadConfig = (): InstanceConfig => {
    const cached = caches.readConfig();
    if (cached !== null) return cached;
    const loaded = readInstanceConfig(store);
    caches.writeConfig(loaded);
    return loaded;
  };
  const vaultCache = caches.vaultCache;
  const vaultSecrets = (refs: readonly VaultRef[]): Readonly<Record<string, string>> =>
    resolveVaultSecrets(refs, stateDir, { backend: loadConfig().vault.backend }, vaultCache);
  return {
    stateDir,
    config: loadConfig,
    registry: () => readActiveRegistry(store),
    vaultSecrets,
    vaultLiterals: (refs) => objectValues(vaultSecrets(refs)),
    allVaultLiterals: () =>
      resolveAllVaultLiterals(
        stateDir,
        objectValues(readActiveRegistry(store)?.resources ?? {}).flatMap((resource) => resource.vaultRefs),
        { backend: loadConfig().vault.backend },
        vaultCache,
      ),
    workerOpts: () => ({ sandbox: loadConfig().worker?.sandbox, env: loadConfig().env }),
  };
}
