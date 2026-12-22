import type { EngineStoreHandle, InstanceConfig, RuntimeEnv } from "@capcli/protocol";
import { canonicalizeJcs, createCapcliError, parseSystemManifestCore } from "@capcli/protocol";
import { readOptionalFileTextAdapter } from "./fs-safe.adapter.js";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
import { stderrLogAdapter } from "./runtime.adapter.js";
import { readRuntimeMeta } from "./sqlite-meta.wire.js";
import { withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { assertEnvMatchCore, deriveStateDirFromDbPathCore } from "./store.core.js";

export const readInstanceConfig = (store: EngineStoreHandle): InstanceConfig =>
  parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);

export function readInstanceFileConfig(stateDir: string): InstanceConfig | null {
  const text = readOptionalFileTextAdapter(`${stateDir}/private/instance.json`);
  return text === null ? null : parseRuntimeInstanceConfigCore(text, "instance.json");
}

export function syncInstanceConfigFromFile(store: EngineStoreHandle, stateDir: string): InstanceConfig {
  const stored = readInstanceConfig(store);
  const fileConfig = readInstanceFileConfig(stateDir);
  if (fileConfig === null) return stored;
  if (fileConfig.env !== stored.env) {
    throw createCapcliError(
      "E_ENV_MISMATCH",
      `instance.json env ${fileConfig.env} does not match pinned instance env ${stored.env}; env is pinned at init`,
      "caller",
    );
  }
  const updated = canonicalizeJcs(fileConfig);
  if (updated === canonicalizeJcs(stored)) return stored;
  withEngineDbAdapter(store, "immediate", (db) => {
    db.run("UPDATE runtime_meta SET instance_config_json = ? WHERE id = 1", [updated]);
  });
  stderrLogAdapter("instance_config_synced_from_file", { env: fileConfig.env, sim_mode: fileConfig.sim.mode });
  if (fileConfig.vault.backend !== stored.vault.backend)
    stderrLogAdapter("vault_backend_synced_from_instance_file", { backend: fileConfig.vault.backend });
  return readInstanceConfig(store);
}

export function syncVaultBackendFromInstanceFile(store: EngineStoreHandle, stateDir: string): InstanceConfig {
  return syncInstanceConfigFromFile(store, stateDir);
}

export const syncInstanceConfigForStore = (store: EngineStoreHandle): InstanceConfig =>
  syncInstanceConfigFromFile(store, deriveStateDirFromDbPathCore(store.dbPath));

export function assertWorkspaceSystemManifest(workspaceDir: string): void {
  const text = readOptionalFileTextAdapter(`${workspaceDir}/system.manifest`);
  if (text !== null) parseSystemManifestCore(text);
}

export const assertEnvMatch = (store: EngineStoreHandle, requestedEnv?: RuntimeEnv): RuntimeEnv =>
  assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
