import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type InstanceConfig,
  type IsolationLevel,
  type RegistryJson,
  type RuntimeEnv,
  type RuntimeMetaRow,
  createCapcliError,
} from "@capcli/protocol";
import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./bundle-archive.adapter";
import { sha256HexAdapter } from "./crypto.adapter";
import type { EngineRegistry, FullCutoverCommitInput } from "./driver.types";
import { detectIsolationLevelAdapter } from "./isolation.adapter";
import { parseEngineRegistryCore, parseRegistryJsonCore } from "./registry.core";
import { nowMsAdapter, stderrLogAdapter } from "./runtime.adapter";
import {
  commitCutoverFullAtomicAdapter,
  execSqliteDdlAdapter,
  readAppliedBundleAdapter,
  readRuntimeMetaAdapter,
  repairQuarantinedCellAdapter,
  seedRuntimeMetaAdapter,
} from "./sqlite-governance.adapter";
import { openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter";
import {
  assertBootPragmaCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  buildCellIndexDdlCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  parseRuntimeInstanceConfigCore,
} from "./store.core";

export function openEngineStore(dbPath: string): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const handle = openEngineDbAdapter(safePath);
  const pragmas = readBootPragmasAdapter(handle);
  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
  execSqliteDdlAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
  return handle;
}

export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256HexAdapter);
  execSqliteDdlAdapter(store, statements);
  return statements;
}

export function repairQuarantinedCell(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
): CellRepairResult {
  const registry = readActiveRegistry(store);
  return repairQuarantinedCellAdapter(store, scopeKey, cellTarget, dropPoison, (cellId) => registry?.cells[cellId]?.concurrency.mode);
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
  seedRuntimeMetaAdapter(store, instanceId, instanceConfigJson, nowMsAdapter());
}

export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMetaAdapter(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundleAdapter(store, meta.active_bundle_sha) : null };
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
  return parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
}

export function assertEnvMatch(store: EngineStoreHandle, requestedEnv?: RuntimeEnv): RuntimeEnv {
  return assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
}

export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  const start = nowMsAdapter();
  try {
    commitCutoverFullAtomicAdapter(store, input);
  } finally {
    const elapsed = nowMsAdapter() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLogAdapter("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}

export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundleAdapter(store, bundleSha);
  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`, "engine");
  return extractBundleZstAdapter(bundle.artifacts_zst, destDir);
}

export function detectStoreIsolation(dbPath: string): IsolationLevel {
  return detectIsolationLevelAdapter(dbPath);
}

export function compressBundleCells(cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array {
  return compressBytesMapZstAdapter(cellJsFiles);
}
