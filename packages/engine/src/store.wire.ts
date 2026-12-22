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
} from "@capcli/protocol";
import { compressBytesMapZstAdapter, unpackBundleZstAdapter } from "./bundle-archive.adapter.js";
import { sha256HexAdapter } from "./crypto.adapter.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { writeFileAtomicAdapter } from "./fs-safe.adapter.js";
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
import { disableWalAutocheckpointAdapter, openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter.js";
import {
  assertBootPragmaCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  buildCellIndexDdlCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  parseRuntimeInstanceConfigCore,
} from "./store.core.js";

export function openEngineStore(dbPath: string): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const handle = openEngineDbAdapter(safePath);
  const pragmas = readBootPragmasAdapter(handle);
  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
  execSqliteDdl(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
  return handle;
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
