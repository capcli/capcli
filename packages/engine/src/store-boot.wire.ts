import type { InstanceConfig } from "@capcli/protocol";
import { assertSqliteFileShape, assertSqliteQuickCheck, openSqlitePair, sha256Hex, stderrLog } from "@capcli/runtime";
import { assertRuntimeEnvConfig } from "./env-policy.wire.js";
import {
  assertEnvMatch,
  assertWorkspaceSystemManifest,
  readInstanceConfig,
  readInstanceFileConfig,
  syncInstanceConfigFromFile,
} from "./instance-sync.wire.js";
import { dbFileExists } from "./sqlite-file.wire.js";
import { applyBootPragmas, applyFreshSchema, assertRuntimeMetaSeeded, readBootPragmas, readSchemaState } from "./store-meta.wire.js";
import { assertBootPragmaCore, assertTopologySupportedCore, deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import {
  ENGINE_SCHEMA_VERSION,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  schemaBootKindCore,
} from "./store-schema.core.js";
import type { EngineCaches, EngineStore, OpenEngineStoreInput } from "./store.types.js";

function createEngineCaches(): EngineCaches {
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
    const bootKind = schemaBootKindCore(readSchemaState(store));
    applyBootPragmas(store);
    if (bootKind === "fresh") {
      applyFreshSchema(store, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], ENGINE_SCHEMA_VERSION);
    }
    const pragmas = readBootPragmas(store);
    assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, ENGINE_SCHEMA_VERSION);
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
    try {
      assertTopologySupportedCore(readInstanceConfig(store).topology_mode);
    } catch (err) {
      if (err instanceof Error && err.name === "UnimplementedError") throw err;
    }
    return;
  }
  assertRuntimeMetaSeeded(store);
  const stateDir = policy.stateDir ?? deriveStateDirFromDbPathCore(store.dbPath);
  const fileConfig = readInstanceFileConfig(stateDir);
  if (fileConfig !== null) assertTopologySupportedCore(fileConfig.topology_mode);
  const config = syncInstanceConfigFromFile(store, stateDir);
  store.caches.writeConfig(config);
  assertTopologySupportedCore(config.topology_mode);
  if (policy.requestedEnv !== undefined) assertEnvMatch(store, policy.requestedEnv);
  if (policy.workspaceDir !== undefined) assertWorkspaceSystemManifest(policy.workspaceDir);
}
