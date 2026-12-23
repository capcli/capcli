import {
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  createCapcliError,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { chmodPrivateFileAdapter, dbFileExistsAdapter, pruneMigrationBackupsAdapter } from "./sqlite-file.adapter.js";
import {
  assertDbIntegrityAdapter,
  attachEngineDbAdapter,
  cachedEngineRegistryAdapter,
  lazyEngineDbHandleAdapter,
  materializeLazyDbAdapter,
  vacuumIntoFileAdapter,
  withEngineDb,
} from "./sqlite-pool.adapter.js";
import { readAppliedBundle, readRuntimeMeta } from "./sqlite-runtime-meta.wire.js";
import {
  applyBootPragmasAdapter,
  applyFreshSchemaAdapter,
  applyMigrationStepAdapter,
  readBootPragmasAdapter,
  readSchemaStateAdapter,
} from "./sqlite-schema.wire.js";
import {
  assertBootPragmaCore,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  deriveStateDirFromDbPathCore,
  planMigrationCore,
} from "./store.core.js";
import type { MigrationStepCore } from "./store.types.js";

interface BackfillSignalRow {
  readonly id: string;
  readonly target: string;
  readonly target_cell: string | null;
  readonly payload_ref: string;
}
const backfillPartitionKey = (row: BackfillSignalRow, registry: EngineRegistry | null): string | null => {
  const parsed = parseSignalTarget(row.target);
  const cellId = row.target_cell ?? (parsed.kind === "cell" ? parsed.cellId : null);
  if (cellId === null) return null;
  try {
    return resolveTargetPartition({
      policy: "backfill",
      parsed,
      targetCell: row.target_cell,
      concurrency: registry?.cells[cellId]?.concurrency,
      payload: () => parseJcs(row.payload_ref),
    }).partitionKey;
  } catch {
    return null;
  }
};
const withPartitionBackfill = (handle: EngineStoreHandle, step: MigrationStepCore): MigrationStepCore => {
  if (step.fromVersion !== 1) return step;
  let registry: EngineRegistry | null = null;
  try {
    const meta = readRuntimeMeta(handle);
    const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(handle, meta.active_bundle_sha) : null;
    registry =
      bundle !== null
        ? cachedEngineRegistryAdapter(handle, bundle.bundle_sha256, () => parseEngineRegistryCore(bundle.registry_json))
        : null;
  } catch {
    registry = null;
  }
  const rows = withEngineDb(handle, "ro", (db) =>
    db.all<BackfillSignalRow>(
      "SELECT id, target, target_cell, payload_ref FROM signals WHERE status IN ('queued','leased') ORDER BY id LIMIT 100000",
    ),
  );
  const updates = rows.flatMap((row) => {
    const key = backfillPartitionKey(row, registry);
    return key === null ? [] : [{ sql: "UPDATE signals SET partition_key = ? WHERE id = ?", params: [key, row.id] as const }];
  });
  return { ...step, updates };
};
interface OpenEngineStoreOptions {
  readonly mustExist?: boolean;
  readonly lazy?: boolean;
}

const assertMigrationShapeCore = (schemaSql: readonly string[], fromVersion: number): void => {
  const joined = schemaSql.join("\n").toLowerCase();
  const signalsSql = schemaSql.find((sql) => sql.toLowerCase().includes("create table signals"))?.toLowerCase() ?? "";
  if (fromVersion === 1 && signalsSql.includes("partition_key"))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "schema v1 database already contains v2 column signals.partition_key; refusing migration, restore a consistent backup",
      culprit: "engine",
    });
  for (const table of ["runtime_meta", "signals", "cells", "journal"]) {
    if (!joined.includes(`create table ${table}`) && !joined.includes(`create table if not exists ${table}`))
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `schema v${fromVersion} database is missing table ${table}`,
        culprit: "engine",
      });
  }
};

function bootEngineStore(handle: EngineStoreHandle, safePath: string, mustExist: boolean): void {
  const existed = dbFileExistsAdapter(safePath);
  attachEngineDbAdapter(handle, mustExist);
  try {
    if (existed) assertDbIntegrityAdapter(handle);
    const schemaState = readSchemaStateAdapter(handle);
    const plan = planMigrationCore(schemaState, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    if (plan.kind === "migrate") assertMigrationShapeCore(schemaState.schemaSql, plan.fromVersion);
    applyBootPragmasAdapter(handle);
    if (plan.kind === "fresh") {
      applyFreshSchemaAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], plan.toVersion);
    } else if (plan.kind === "migrate") {
      const privateDir = `${deriveStateDirFromDbPathCore(safePath)}/private`;
      const backupPath = `${privateDir}/pre-migration-v${plan.fromVersion}-to-v${plan.toVersion}.db`;
      if (!dbFileExistsAdapter(backupPath)) {
        vacuumIntoFileAdapter(handle, privateDir, backupPath);
        chmodPrivateFileAdapter(backupPath);
      }
      pruneMigrationBackupsAdapter(privateDir, backupPath);
      pruneMigrationBackupsAdapter(deriveStateDirFromDbPathCore(safePath), backupPath);
      for (const step of plan.steps) applyMigrationStepAdapter(handle, withPartitionBackfill(handle, step));
    }
    const pragmas = readBootPragmasAdapter(handle);
    assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    assertSchemaFingerprintCore(readSchemaStateAdapter(handle).schemaSql, sha256Hex);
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
