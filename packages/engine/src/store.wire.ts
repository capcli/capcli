import {
  type BundleRow,
  type CellRepairResult,
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type FullCutoverCommitInput,
  type RegistryJson,
  type RuntimeMetaRow,
  createCapcliError,
} from "@capcli/protocol";
import { nowMs, sha256Hex, stderrLog } from "@capcli/runtime";
import { compressBytesMapZstAdapter } from "./bundle-archive.adapter.js";
import type { EngineRegistry } from "./driver.types.js";
import { detectIsolationLevelAdapter } from "./isolation.adapter.js";
import { parseEngineRegistryCore, parseRegistryJson } from "./registry.core.js";
import { repairQuarantinedCellDb } from "./sqlite-cells.wire.js";
import { commitCutoverFullAtomicRaw } from "./sqlite-cutover.wire.js";
import { readAppliedBundle, readRuntimeMeta, seedRuntimeMeta } from "./sqlite-runtime-meta.wire.js";
import { execSqliteDdl } from "./sqlite-schema.wire.js";
import { buildCellIndexDdlCore } from "./store.core.js";
export { disableWalAutocheckpoint } from "./sqlite-pool.adapter.js";
export { hydrateBundleArtifacts } from "./store-bundle.wire.js";
export { openEngineStore } from "./store-boot.wire.js";

export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  maxIndexes?: number,
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256Hex, maxIndexes);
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

export const readActiveRegistry = (store: EngineStoreHandle): EngineRegistry | null => {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null;
};

export const readActiveRegistryJson = (store: EngineStoreHandle): RegistryJson | null => {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
};

export const initRuntimeMeta = (store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void =>
  seedRuntimeMeta(store, instanceId, instanceConfigJson, 0);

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

export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expectedBaseSha) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `cutover base ${activeSha ?? "none"} != ${input.expectedBaseSha ?? "none"}`,
      culprit: "caller",
    });
  }
  for (const cellId of Object.keys(input.cellIndexes).sort()) {
    const specs = input.cellIndexes[cellId];
    if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, input.maxIndexes);
  }
  const start = nowMs();
  try {
    commitCutoverFullAtomicRaw(store, input);
  } finally {
    const elapsed = nowMs() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLog("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}
export const detectStoreIsolation: typeof detectIsolationLevelAdapter = detectIsolationLevelAdapter;

export const compressBundleCells: typeof compressBytesMapZstAdapter = compressBytesMapZstAdapter;
