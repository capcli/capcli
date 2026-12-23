import { objectValues } from "@capcli/protocol";
import type { EngineStoreHandle, InstanceConfig, RegistryJson, RuntimeEnv, VaultRef } from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { handleCaches } from "./sqlite-pool.adapter.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import { readActiveRegistry, readActiveRegistryJson } from "./store.wire.js";
import { resolveAllVaultLiterals, resolveVaultSecrets } from "./vault.wire.js";

export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => EngineRegistry | null;
  readonly registryJson: () => RegistryJson | null;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly vaultLiterals: (refs: readonly VaultRef[]) => readonly string[];
  readonly allVaultLiterals: () => readonly string[];
  readonly workerOpts: () => { readonly sandbox?: "required" | "cooperative" | undefined; readonly env: RuntimeEnv };
}

export function loadExecutionContext(store: EngineStoreHandle): ExecutionContext {
  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
  const caches = handleCaches(store);
  const loadConfig = (): InstanceConfig => {
    if (!caches.configLoaded) {
      caches.configValue = readInstanceConfig(store);
      caches.configLoaded = true;
    }
    return caches.configValue as InstanceConfig;
  };
  const vaultCache = caches.vaultCache;
  const vaultSecrets = (refs: readonly VaultRef[]): Readonly<Record<string, string>> =>
    resolveVaultSecrets(refs, stateDir, { backend: loadConfig().vault.backend }, vaultCache);
  return {
    stateDir,
    config: loadConfig,
    registry: () => readActiveRegistry(store),
    registryJson: () => readActiveRegistryJson(store),
    vaultSecrets,
    vaultLiterals: (refs) => objectValues(vaultSecrets(refs)),
    allVaultLiterals: () =>
      resolveAllVaultLiterals(
        stateDir,
        objectValues(readActiveRegistry(store)?.resources ?? {}).flatMap((resource) => resource.vault_refs),
        { backend: loadConfig().vault.backend },
        vaultCache,
      ),
    workerOpts: () => ({ sandbox: loadConfig().worker?.sandbox, env: loadConfig().env }),
  };
}
