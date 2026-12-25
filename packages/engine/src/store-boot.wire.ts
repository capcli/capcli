import { FROZEN_LIMITS, type InstanceConfig } from "@capcli/protocol";
import { assertSqliteFileShape, assertSqliteQuickCheck, openSqlitePair, sha256Hex, stderrLog, vacuumSqliteInto } from "@capcli/runtime";
import { assertRuntimeEnvConfig } from "./env-policy.wire.js";
import {
  assertEnvMatch,
  assertWorkspaceSystemManifest,
  readInstanceConfig,
  readInstanceFileConfig,
  syncInstanceConfigFromFile,
} from "./instance-sync.wire.js";
import { chmodPrivateFile, dbFileExists, pruneMigrationBackups } from "./sqlite-file.wire.js";
import {
  applyBootPragmas,
  applyFreshSchema,
  applyMigrationStep,
  assertRuntimeMetaSeeded,
  readBootPragmas,
  readSchemaState,
} from "./store-meta.repo.js";
import { assertBootPragmaCore, assertTopologySupportedCore, deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import {
  assertMigrationShapeCore,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  planMigrationCore,
} from "./store-schema.core.js";
import type { EngineCaches, EngineStore, OpenEngineStoreInput } from "./store.types.js";
import { createVaultCacheCore } from "./vault-policy.core.js";

/**
 * Per-store mutable state encapsulated behind controller methods: config
 * slot, commit listeners, and the in-flight counter are closure state, so
 * no caller mutates a shared bag on the EngineStore value. Listener faults
 * are logged and swallowed: a waiter must never break the committer
 * (waiters also re-check on a safety timer for cross-process commits).
 */
export function createEngineCaches(): EngineCaches {
  let config: InstanceConfig | null = null;
  const commitListeners = new Set<() => void>();
  let inFlightTurns = 0;
  const notifyCommit = (): void => {
    for (const listener of [...commitListeners]) {
      try {
        listener();
      } catch (err) {
        stderrLog("store_commit_listener_fault", { error: err instanceof Error ? err.message : String(err) });
      }
    }
  };
  return {
    registry: new Map(),
    vaultCache: createVaultCacheCore(),
    readConfig: () => config,
    writeConfig: (next) => {
      config = next;
    },
    subscribeCommit: (listener) => {
      commitListeners.add(listener);
      return () => {
        commitListeners.delete(listener);
      };
    },
    notifyCommit,
    beginInFlightTurn: () => {
      inFlightTurns += 1;
    },
    endInFlightTurn: () => {
      inFlightTurns = Math.max(0, inFlightTurns - 1);
      notifyCommit();
    },
    readInFlightTurns: () => inFlightTurns,
  };
}

/**
 * Open is eager and total: either a fully booted EngineStore with policy
 * enforced, or a throw with the sqlite pair closed. No lazy handle, no
 * WeakMap. Policy "existing" syncs instance.json, asserts env/manifest/
 * runtime-env/topology before handing the store out; "bootstrap" is for
 * fresh/init/scenario/snapshot opens where runtime_meta may be unseeded
 * (seeded config topology is still checked).
 */
export function openEngineStore(input: OpenEngineStoreInput): EngineStore {
  const safePath = assertSafeDbPathCore(input.dbPath);
  const mustExist = input.mustExist === true;
  assertRuntimeEnvConfig();
  assertSqliteFileShape(safePath, {
    mustExist,
    missingRemedy: `workspace not initialized: no database at ${safePath}; run capcli init`,
    missingNextCommand: "capcli init",
  });
  const existed = dbFileExists(safePath);
  const session = openSqlitePair(safePath, { mustExist });
  let closed = false;
  const store: EngineStore = {
    dbPath: safePath,
    caches: createEngineCaches(),
    session,
    close: () => {
      if (closed) return;
      closed = true;
      session.close();
    },
  };
  try {
    if (existed) assertSqliteQuickCheck(safePath, session.rw);
    const schemaState = readSchemaState(store);
    const plan = planMigrationCore(schemaState, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    if (plan.kind === "migrate") assertMigrationShapeCore(schemaState.schemaSql, plan.fromVersion);
    applyBootPragmas(store);
    if (plan.kind === "fresh") {
      applyFreshSchema(store, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], plan.toVersion);
    } else if (plan.kind === "migrate") {
      const privateDir = `${deriveStateDirFromDbPathCore(safePath)}/private`;
      const backupPath = `${privateDir}/pre-migration-v${plan.fromVersion}-to-v${plan.toVersion}.db`;
      if (!dbFileExists(backupPath)) {
        vacuumSqliteInto(session.rw, privateDir, backupPath);
        chmodPrivateFile(backupPath);
      }
      pruneMigrationBackups(privateDir, backupPath);
      pruneMigrationBackups(deriveStateDirFromDbPathCore(safePath), backupPath);
      for (const step of plan.steps) applyMigrationStep(store, step);
    }
    const pragmas = readBootPragmas(store);
    assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    assertSchemaFingerprintCore(readSchemaState(store).schemaSql, sha256Hex);
    enforceBootPolicy(store, input);
    return store;
  } catch (err) {
    store.close();
    throw err;
  }
}

function enforceBootPolicy(store: EngineStore, input: OpenEngineStoreInput): void {
  const policy = input.policy;
  if (policy.kind === "bootstrap") {
    // Snapshot/scenario copies may carry a seeded config: sharded still fails loudly.
    try {
      assertTopologySupportedCore(readInstanceConfig(store).topology_mode);
    } catch (err) {
      if (err instanceof Error && err.name === "UnimplementedError") throw err;
      // unseeded runtime_meta is expected under bootstrap
    }
    return;
  }
  assertRuntimeMetaSeeded(store);
  const stateDir = policy.stateDir ?? deriveStateDirFromDbPathCore(store.dbPath);
  // Reject sharded file config before sync writes it into the store.
  const fileConfig = readInstanceFileConfig(stateDir);
  if (fileConfig !== null) assertTopologySupportedCore(fileConfig.topology_mode);
  const config = syncInstanceConfigFromFile(store, stateDir);
  store.caches.writeConfig(config);
  assertTopologySupportedCore(config.topology_mode);
  if (policy.requestedEnv !== undefined) assertEnvMatch(store, policy.requestedEnv);
  if (policy.workspaceDir !== undefined) assertWorkspaceSystemManifest(policy.workspaceDir);
}
