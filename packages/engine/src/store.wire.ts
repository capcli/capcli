import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type FullCutoverCommitInput,
  type InstanceConfig,
  type IsolationLevel,
  type RegistryJson,
  type RuntimeEnv,
  type RuntimeMetaRow,
  createCapcliError,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { compressBytesMapZstAdapter, unpackBundleZstAdapter } from "./bundle-archive.adapter.js";
import { sha256HexAdapter } from "./crypto.adapter.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
import { detectIsolationLevelAdapter } from "./isolation.adapter.js";
import { parseEngineRegistryCore, parseRegistryJsonCore } from "./registry.core.js";
import { nowMsAdapter, stderrLogAdapter } from "./runtime.adapter.js";
import {
  commitCutoverFullAtomicRaw,
  execSqliteDdl,
  readAppliedBundle,
  readRuntimeMeta,
  repairQuarantinedCellDb,
  seedRuntimeMeta,
} from "./sqlite-meta.wire.js";
import {
  applyBootPragmasAdapter,
  applyFreshSchemaAdapter,
  applyMigrationStepAdapter,
  disableWalAutocheckpointAdapter,
  openEngineDbAdapter,
  readBootPragmasAdapter,
  readSchemaStateAdapter,
  vacuumIntoFileAdapter,
  withEngineDbAdapter,
} from "./sqlite-pool.adapter.js";
import {
  assertBootPragmaCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  buildCellIndexDdlCore,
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
  const conc = registry?.cells[cellId]?.concurrency;
  if (conc?.mode === "singleton") return "_singleton";
  if (conc?.mode === "stateless") return "_stateless";
  if (parsed.kind === "cell" && parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (conc?.mode !== "partitioned") return null;
  try {
    const payload = parseJcs(row.payload_ref);
    return isJcsObject(payload) ? (extractPartitionKeyFromPayload(conc, payload) ?? null) : null;
  } catch {
    return null;
  }
};

const withPartitionBackfill = (handle: EngineStoreHandle, step: MigrationStepCore): MigrationStepCore => {
  if (step.fromVersion !== 1) return step;
  let registry: EngineRegistry | null = null;
  try {
    registry = readActiveRegistry(handle);
  } catch {
    registry = null;
  }
  const rows = withEngineDbAdapter(handle, "ro", (db) =>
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

export function openEngineStore(dbPath: string): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const handle = openEngineDbAdapter(safePath);
  try {
    const plan = planMigrationCore(readSchemaStateAdapter(handle), FROZEN_LIMITS.DB_SCHEMA_VERSION);
    applyBootPragmasAdapter(handle);
    if (plan.kind === "fresh") {
      applyFreshSchemaAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], plan.toVersion);
    } else if (plan.kind === "migrate") {
      const dir = deriveStateDirFromDbPathCore(safePath);
      vacuumIntoFileAdapter(handle, dir, `${dir}/pre-migration-v${plan.fromVersion}-to-v${plan.toVersion}-${nowMsAdapter()}.db`);
      for (const step of plan.steps) applyMigrationStepAdapter(handle, withPartitionBackfill(handle, step));
    }
    const pragmas = readBootPragmasAdapter(handle);
    assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    assertSchemaFingerprintCore(readSchemaStateAdapter(handle).schemaSql, sha256HexAdapter);
    return handle;
  } catch (err) {
    handle.close();
    throw err;
  }
}

export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  maxIndexes?: number,
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256HexAdapter, maxIndexes);
  execSqliteDdl(store, statements);
  return statements;
}

export function repairQuarantinedCell(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
): CellRepairResult {
  const registry = readActiveRegistry(store);
  return repairQuarantinedCellDb(store, scopeKey, cellTarget, dropPoison, (cellId: string) => registry?.cells[cellId]?.concurrency.mode);
}

export function readActiveRegistry(store: EngineStoreHandle): EngineRegistry | null {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null;
}

export function readActiveRegistryJson(store: EngineStoreHandle): RegistryJson | null {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
}

export function initRuntimeMeta(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void {
  seedRuntimeMeta(store, instanceId, instanceConfigJson, nowMsAdapter());
}

export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMeta(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null };
}

export function readActiveState(store: EngineStoreHandle): {
  readonly meta: RuntimeMetaRow;
  readonly bundle: BundleRow | null;
  readonly registry: EngineRegistry | null;
} {
  const { meta, bundle } = readActiveBundle(store);
  return { meta, bundle, registry: bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null };
}

export function readInstanceConfig(store: EngineStoreHandle): InstanceConfig {
  return parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);
}

export function assertEnvMatch(store: EngineStoreHandle, requestedEnv?: RuntimeEnv): RuntimeEnv {
  return assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
}

export function disableWalAutocheckpoint(store: EngineStoreHandle): void {
  disableWalAutocheckpointAdapter(store);
}

export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expectedBaseSha) {
    throw createCapcliError("E_CAS_DRIFT", `cutover base ${activeSha ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
  }
  for (const cellId of Object.keys(input.cellIndexes).sort()) {
    const specs = input.cellIndexes[cellId];
    if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, input.maxIndexes);
  }
  const start = nowMsAdapter();
  try {
    commitCutoverFullAtomicRaw(store, input);
  } finally {
    const elapsed = nowMsAdapter() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLogAdapter("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}

export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundle(store, bundleSha);
  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`, "engine");
  const unpacked = unpackBundleZstAdapter(bundle.artifacts_zst, destDir);
  for (const file of unpacked.files) writeFileAtomicAdapter(file.filePath, file.bytes, { mode: 0o600 });
  return unpacked.root;
}

export function detectStoreIsolation(dbPath: string): IsolationLevel {
  return detectIsolationLevelAdapter(dbPath);
}

export function compressBundleCells(cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array {
  return compressBytesMapZstAdapter(cellJsFiles);
}
