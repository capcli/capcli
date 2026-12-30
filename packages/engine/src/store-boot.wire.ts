import type { InstanceConfig } from "@capcli/protocol";
import { assertSqliteFileShape, assertSqliteQuickCheck, openSqliteDatabase, openSqlitePair, sha256Hex, stderrLog } from "@capcli/runtime";
import { assertRuntimeEnvConfig } from "./env-policy.wire.js";
import { errMessageCore } from "./fault.core.js";
import { assertEnvMatch, assertInstanceConfigNoDrift, assertWorkspaceSystemManifest } from "./instance-sync.wire.js";
import { acquireDbFileLock, acquireLiveDbPathLock, dbFileExists } from "./sqlite-file.wire.js";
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
import { createEngineTxn } from "./store-txn.wire.js";
import type { EngineCaches, EngineStore, OpenEngineStoreInput } from "./store.types.js";
import { readInstanceConfig } from "./store.wire.js";

function createEngineCaches(session: ReturnType<typeof openSqlitePair>, readonly: boolean): EngineCaches {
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
    mirrorFenced: () => {
      if (mirrorFenced) return true;
      try {
        const row = session.ro.get<{ mirror_fenced: number }>("SELECT mirror_fenced FROM runtime_meta WHERE id = 1");
        if (row !== null && row.mirror_fenced !== 0) mirrorFenced = true;
      } catch (err) {
        const message = errMessageCore(err);
        if (!/no such (?:table|column)/i.test(message)) mirrorFenced = true;
      }
      return mirrorFenced;
    },
    markMirrorFenced: () => {
      mirrorFenced = true;
      if (readonly) return;
      try {
        session.rw.run("UPDATE runtime_meta SET mirror_fenced = 1 WHERE id = 1");
      } catch {
        return;
      }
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
  if (mustExist && !dbFileExists(safePath))
    assertSqliteFileShape(safePath, {
      mustExist,
      missingRemedy: `workspace not initialized: no database at ${safePath}; run capcli init`,
      missingNextCommand: "capcli init",
    });
  const pathLock = readonly ? null : acquireLiveDbPathLock(safePath);
  let fileLock: ReturnType<typeof acquireDbFileLock> | null = null;
  let session: ReturnType<typeof openSqlitePair>;
  let existed = false;
  try {
    assertSqliteFileShape(safePath, {
      mustExist,
      missingRemedy: `workspace not initialized: no database at ${safePath}; run capcli init`,
      missingNextCommand: "capcli init",
    });
    existed = dbFileExists(safePath);
    fileLock = readonly ? null : acquireDbFileLock(safePath);
    session = readonly ? openReadonlySession(safePath) : openSqlitePair(safePath, { mustExist });
  } catch (err) {
    fileLock?.release();
    pathLock?.release();
    throw err;
  }
  let closed = false;
  const caches = createEngineCaches(session, readonly);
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
        fileLock?.release();
        pathLock?.release();
      }
    },
  };
  try {
    verifyBoot(store, input, safePath, session, existed, readonly);
    return store;
  } catch (err) {
    store.close();
    throw err;
  }
}

function verifyBoot(
  store: EngineStore,
  input: OpenEngineStoreInput,
  safePath: string,
  session: ReturnType<typeof openSqlitePair>,
  existed: boolean,
  readonly: boolean,
): void {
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
