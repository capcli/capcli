import type { InstanceConfig, RuntimeEnv } from "@capcli/protocol";
import { DiagCode, canonicalizeJcs, createCapcliError, parseSystemManifest } from "@capcli/protocol";
import { readOptionalTextFile } from "@capcli/runtime";
import { stderrLog } from "@capcli/runtime";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import { assertEnvMatchCore, assertTopologySupportedCore, deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import { bumpMutationSeq, withEngineDb } from "./store-txn.wire.js";
import type { EngineStore } from "./store.types.js";
import { readInstanceConfig } from "./store.wire.js";

export function readInstanceFileConfig(stateDir: string): InstanceConfig | null {
  const text = readOptionalTextFile(`${stateDir}/private/instance.json`);
  return text === null ? null : parseRuntimeInstanceConfigCore(text, "instance.json");
}

const withFileConfig = (
  store: EngineStore,
  stateDir: string,
  apply: (stored: InstanceConfig, fileConfig: InstanceConfig) => InstanceConfig,
): InstanceConfig => {
  const stored = readInstanceConfig(store);
  const fileConfig = readInstanceFileConfig(stateDir);
  return fileConfig === null ? stored : apply(stored, fileConfig);
};

export function assertInstanceConfigNoDrift(store: EngineStore, stateDir: string): InstanceConfig {
  return withFileConfig(store, stateDir, (stored, fileConfig) => {
    if (canonicalizeJcs(fileConfig) !== canonicalizeJcs(stored)) {
      throw createCapcliError({
        code: DiagCode.E_ENV_MISMATCH,
        remedy: `instance.json drifted from pinned instance_config_json (env ${fileConfig.env} vs ${stored.env}); instance_config_json is authoritative at boot, run capcli init --refresh-surface to reload instance.json into instance_config_json`,
        culprit: "caller",
      });
    }
    return stored;
  });
}

export function syncInstanceConfigFromFile(store: EngineStore, stateDir: string): InstanceConfig {
  return withFileConfig(store, stateDir, (stored, fileConfig) => {
    if (fileConfig.env !== stored.env) {
      throw createCapcliError({
        code: DiagCode.E_ENV_MISMATCH,
        remedy: `instance.json env ${fileConfig.env} does not match pinned instance env ${stored.env}; env is pinned at init`,
        culprit: "caller",
      });
    }
    assertTopologySupportedCore(fileConfig.topology_mode);
    const updated = canonicalizeJcs(fileConfig);
    if (updated === canonicalizeJcs(stored)) return stored;
    assertMirrorSyncVerifiableSync(store);
    withEngineDb(store, "immediate", (db) => {
      db.run("UPDATE runtime_meta SET instance_config_json = ? WHERE id = 1", [updated]);
      bumpMutationSeq(db, "meta");
    });
    store.caches.writeConfig(fileConfig);
    stderrLog("instance_config_synced_from_file", { env: fileConfig.env, sim_mode: fileConfig.sim.mode });
    if (fileConfig.vault.backend !== stored.vault.backend)
      stderrLog("vault_backend_synced_from_instance_file", { backend: fileConfig.vault.backend });
    return readInstanceConfig(store);
  });
}

export const syncInstanceConfigForStore = (store: EngineStore): InstanceConfig =>
  syncInstanceConfigFromFile(store, deriveStateDirFromDbPathCore(store.dbPath));

export function assertWorkspaceSystemManifest(workspaceDir: string): void {
  const text = readOptionalTextFile(`${workspaceDir}/system.manifest`);
  if (text !== null) parseSystemManifest(text);
}

export const assertEnvMatch = (store: EngineStore, requestedEnv?: RuntimeEnv): RuntimeEnv =>
  assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
