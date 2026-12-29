import type { InstanceConfig } from "@capcli/protocol";
import {
  acquireExclusiveFileLock,
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  openSqliteDatabase,
  openSqlitePair,
  sha256Hex,
  stderrLog,
} from "@capcli/runtime";
import { assertRuntimeEnvConfig } from "./env-policy.wire.js";
import { errMessageCore } from "./fault.core.js";
import { assertEnvMatch, assertInstanceConfigNoDrift, assertWorkspaceSystemManifest } from "./instance-sync.wire.js";
import { dbFileExists } from "./sqlite-file.wire.js";
import { applyBootPragmas, applyFreshSchema, assertRuntimeMetaSeeded, readBootPragmas, readSchemaState } from "./store-meta.wire.js";
import {
  assertBootPragmaCore,
  assertTopologySupportedCore,
  deriveStateDirFromDbPathCore,
  isLiveDbPathCore,
  liveDbLockPathCore,
} from "./store-policy.core.js";
import {
  ENGINE_SCHEMA_VERSION,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  schemaBootKindCore,
} from "./store-schema.core.js";
import { createEngineTxn } from "./store-txn.wire.js";
import type { EngineCaches, EngineStore, OpenEngineStoreInput } from "./store.types.js";
import { readInstanceConfig } from "./store.wire.js";

function createEngineCaches(): EngineCaches {
  let config: InstanceConfig | null = null;
  const commitListeners = new Set<() => void>();
  let inFlightTurns = 0;
  let mirrorFenced = false;
  const notifyCommit = (): void => {
    for (const listener of [...commitListeners]) {
      try {
        listener();
      } catch (err) {
        stderrLog("store_commit_listener_fault", { error: errMessageCore(err) });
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
    mirrorFenced: () => mirrorFenced,
    markMirrorFenced: () => {
      mirrorFenced = true;
    },
  };
}

const openReadonlySession = (dbPath: string): ReturnType<typeof openSqlitePair> => {
  const rw = openSqliteDatabase(dbPath, { readonly: true, pragmas: { busyTimeoutMs: 500, queryOnly: true } });
  try {
    const ro = openSqliteDatabase(dbPath, { readonly: true, pragmas: { busyTimeoutMs: 500, queryOnly: true } });
    rw.session.exec("PRAGMA synchronous = FULL;");
    return {
      rw: rw.session,
      ro: ro.session,
      close: () => {
        ro.close();
        rw.close();
      },
    };
  } catch (err) {
    rw.close();
    throw err;
  }
};

export function openEngineStore(input: OpenEngineStoreInput): EngineStore {
  const safePath = assertSafeDbPathCore(input.dbPath);
  const readonly = input.policy.kind === "readonly";
  const mustExist = readonly || input.mustExist === true;
  assertRuntimeEnvConfig();
  assertSqliteFileShape(safePath, {
    mustExist,
    missingRemedy: `workspace not initialized: no database at ${safePath}; run capcli init`,
    missingNextCommand: "capcli init",
  });
  const existed = dbFileExists(safePath);
  const lock = !readonly && isLiveDbPathCore(safePath) ? acquireExclusiveFileLock(liveDbLockPathCore(safePath)) : null;
  let session: ReturnType<typeof openSqlitePair>;
  try {
    session = readonly ? openReadonlySession(safePath) : openSqlitePair(safePath, { mustExist });
  } catch (err) {
    lock?.release();
    throw err;
  }
  let closed = false;
  const caches = createEngineCaches();
  const store: EngineStore = {
    dbPath: safePath,
    caches,
    session,
    txn: createEngineTxn(session, caches),
    close: () => {
      if (closed) return;
      closed = true;
      try {
        session.close();
      } finally {
        lock?.release();
      }
    },
  };
  try {
    if (existed) assertSqliteQuickCheck(safePath, session.rw);
    const bootKind = schemaBootKindCore(readSchemaState(store));
    if (!readonly) applyBootPragmas(store);
    if (bootKind === "fresh" && !readonly) {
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
  const config = policy.allowDrift === true ? readInstanceConfig(store) : assertInstanceConfigNoDrift(store, stateDir);
  store.caches.writeConfig(config);
  assertTopologySupportedCore(config.topology_mode);
  if (policy.requestedEnv !== undefined) assertEnvMatch(store, policy.requestedEnv);
  if (policy.workspaceDir !== undefined) assertWorkspaceSystemManifest(policy.workspaceDir);
}
