import type { InstanceConfig, RuntimeEnv } from "@capcli/protocol";
import { DiagCode, canonicalizeJcs, createCapcliError, parseSystemManifest } from "@capcli/protocol";
import { readOptionalTextFile } from "@capcli/runtime";
import { stderrLog } from "@capcli/runtime";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
import { readRuntimeMeta } from "./store-meta.repo.js";
import { assertEnvMatchCore, deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import { withEngineDb } from "./store-txn.core.js";
import type { EngineStore } from "./store.types.js";

export const readInstanceConfig = (store: EngineStore): InstanceConfig =>
  parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);

export function readInstanceFileConfig(stateDir: string): InstanceConfig | null {
  const text = readOptionalTextFile(`${stateDir}/private/instance.json`);
  return text === null ? null : parseRuntimeInstanceConfigCore(text, "instance.json");
}

export function syncInstanceConfigFromFile(store: EngineStore, stateDir: string): InstanceConfig {
  const stored = readInstanceConfig(store);
  const fileConfig = readInstanceFileConfig(stateDir);
  if (fileConfig === null) return stored;
  if (fileConfig.env !== stored.env) {
    throw createCapcliError({
      code: DiagCode.E_ENV_MISMATCH,
      remedy: `instance.json env ${fileConfig.env} does not match pinned instance env ${stored.env}; env is pinned at init`,
      culprit: "caller",
    });
  }
  const updated = canonicalizeJcs(fileConfig);
  if (updated === canonicalizeJcs(stored)) return stored;
  withEngineDb(store, "immediate", (db) => {
    db.run("UPDATE runtime_meta SET instance_config_json = ? WHERE id = 1", [updated]);
  });
  stderrLog("instance_config_synced_from_file", { env: fileConfig.env, sim_mode: fileConfig.sim.mode });
  if (fileConfig.vault.backend !== stored.vault.backend)
    stderrLog("vault_backend_synced_from_instance_file", { backend: fileConfig.vault.backend });
  return readInstanceConfig(store);
}

export const syncInstanceConfigForStore = (store: EngineStore): InstanceConfig =>
  syncInstanceConfigFromFile(store, deriveStateDirFromDbPathCore(store.dbPath));

export function assertWorkspaceSystemManifest(workspaceDir: string): void {
  const text = readOptionalTextFile(`${workspaceDir}/system.manifest`);
  if (text !== null) parseSystemManifest(text);
}

export const assertEnvMatch = (store: EngineStore, requestedEnv?: RuntimeEnv): RuntimeEnv =>
  assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
