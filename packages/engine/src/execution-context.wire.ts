import { objectValues } from "@capcli/protocol";
import type { EngineStoreHandle, InstanceConfig, RegistryJson, RuntimeEnv, VaultRef } from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { deriveStateDirFromDbPathCore } from "./store.core.js";
import { readActiveRegistry, readActiveRegistryJson } from "./store.wire.js";
import { resolveAllVaultLiterals, resolveVaultSecrets } from "./vault.wire.js";

export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => EngineRegistry | null;
  readonly registryJson: () => RegistryJson | null;
  readonly vaultSecrets: (refs: readonly VaultRef[], nowMs: number) => Readonly<Record<string, string>>;
  readonly vaultLiterals: (refs: readonly VaultRef[], nowMs: number) => readonly string[];
  readonly allVaultLiterals: () => readonly string[];
  readonly workerOpts: () => { readonly sandbox?: "required" | "cooperative" | undefined; readonly env: RuntimeEnv };
}

export function loadExecutionContext(store: EngineStoreHandle): ExecutionContext {
  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
  let config: InstanceConfig | undefined;
  const registryCache: { loaded: boolean; value: EngineRegistry | null } = { loaded: false, value: null };
  const registryJsonCache: { loaded: boolean; value: RegistryJson | null } = { loaded: false, value: null };
  const loadConfig = (): InstanceConfig => {
    config ??= readInstanceConfig(store);
    return config;
  };
  const vaultSecrets = (refs: readonly VaultRef[], nowMs: number): Readonly<Record<string, string>> =>
    resolveVaultSecrets(refs, stateDir, nowMs, { backend: loadConfig().vault.backend });
  const loadRegistry = (): EngineRegistry | null => {
    if (!registryCache.loaded) {
      registryCache.value = readActiveRegistry(store);
      registryCache.loaded = true;
    }
    return registryCache.value;
  };
  return {
    stateDir,
    config: loadConfig,
    registry: loadRegistry,
    registryJson: () => {
      if (!registryJsonCache.loaded) {
        registryJsonCache.value = readActiveRegistryJson(store);
        registryJsonCache.loaded = true;
      }
      return registryJsonCache.value;
    },
    vaultSecrets,
    vaultLiterals: (refs, nowMs) => objectValues(vaultSecrets(refs, nowMs)),
    allVaultLiterals: () =>
      resolveAllVaultLiterals(
        stateDir,
        objectValues(loadRegistry()?.resources ?? {}).flatMap((resource) => resource.vaultRefs),
        { backend: loadConfig().vault.backend },
      ),
    workerOpts: () => ({ sandbox: loadConfig().worker?.sandbox, env: loadConfig().env }),
  };
}
