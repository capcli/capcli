import { type EngineStoreHandle, FROZEN_LIMITS } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { chmodPrivateFileAdapter, dbFileExistsAdapter, pruneMigrationBackupsAdapter } from "./sqlite-file.adapter.js";
import {
  assertDbIntegrityAdapter,
  attachEngineDbAdapter,
  lazyEngineDbHandleAdapter,
  materializeLazyDbAdapter,
  vacuumIntoFileAdapter,
} from "./sqlite-pool.adapter.js";
import { applyBootPragmas, applyFreshSchema, applyMigrationStep, readBootPragmas, readSchemaState } from "./sqlite-schema.wire.js";
import { assertBootPragmaCore, deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import {
  assertMigrationShapeCore,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  planMigrationCore,
} from "./store-schema.core.js";

interface OpenEngineStoreOptions {
  readonly mustExist?: boolean;
  readonly lazy?: boolean;
}

function bootEngineStore(handle: EngineStoreHandle, safePath: string, mustExist: boolean): void {
  const existed = dbFileExistsAdapter(safePath);
  attachEngineDbAdapter(handle, mustExist);
  try {
    if (existed) assertDbIntegrityAdapter(handle);
    const schemaState = readSchemaState(handle);
    const plan = planMigrationCore(schemaState, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    if (plan.kind === "migrate") assertMigrationShapeCore(schemaState.schemaSql, plan.fromVersion);
    applyBootPragmas(handle);
    if (plan.kind === "fresh") {
      applyFreshSchema(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], plan.toVersion);
    } else if (plan.kind === "migrate") {
      const privateDir = `${deriveStateDirFromDbPathCore(safePath)}/private`;
      const backupPath = `${privateDir}/pre-migration-v${plan.fromVersion}-to-v${plan.toVersion}.db`;
      if (!dbFileExistsAdapter(backupPath)) {
        vacuumIntoFileAdapter(handle, privateDir, backupPath);
        chmodPrivateFileAdapter(backupPath);
      }
      pruneMigrationBackupsAdapter(privateDir, backupPath);
      pruneMigrationBackupsAdapter(deriveStateDirFromDbPathCore(safePath), backupPath);
      for (const step of plan.steps) applyMigrationStep(handle, step);
    }
    const pragmas = readBootPragmas(handle);
    assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    assertSchemaFingerprintCore(readSchemaState(handle).schemaSql, sha256Hex);
  } catch (err) {
    handle.close();
    throw err;
  }
}

export function openEngineStore(dbPath: string, options: OpenEngineStoreOptions = {}): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const mustExist = options.mustExist === true;
  const handle = lazyEngineDbHandleAdapter(safePath, (h) => bootEngineStore(h, safePath, mustExist));
  if (options.lazy !== true) materializeLazyDbAdapter(handle);
  return handle;
}
