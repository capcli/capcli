import {
  type EngineStoreHandle,
  commitAppliedBundle,
  createBackupSnapshot,
  reconcileCellIndexes,
  resolveVaultSecrets,
} from "@capcli/engine";
import type { RegistryJson } from "@capcli/protocol";
import { canonicalizeJcs } from "@capcli/sdk";
import type { ApplyOptions, ApplyResult, PendingApplyRow, PendingApplyStatus } from "./apply.types";
import {
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  evaluateApplyGateMatrixCore,
  executeApplyCutoverCore,
  listPendingAppliesCore,
  resolvePendingApplyCore,
} from "./diff.core";
import type { StagedBundleArtifact } from "./verify.types";

export function applyBundleCutover(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  snapshotDir: string,
): ApplyResult {
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
  buildSemanticRiskCardCore(prevRegistry, bundle.registry, 0);
  createBackupSnapshot(store, snapshotDir);
  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
    reconcileCellIndexes(store, cellId, cellEntry.indexes);
  }
  resolveVaultSecrets([]);
  commitAppliedBundle(store, {
    bundle_sha256: bundle.bundle_sha256,
    registry_json: canonicalizeJcs({ bundle_sha256: bundle.bundle_sha256 }),
    contracts_dts: bundle.contracts_dts,
    artifacts_zst: new Uint8Array(),
  });
  return executeApplyCutoverCore(bundle);
}

export function resolvePendingApply(_store: EngineStoreHandle, pendingId: string, action: "approve" | "reject"): PendingApplyRow {
  return resolvePendingApplyCore(pendingId, action);
}

export function listPendingApplies(_store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return listPendingAppliesCore(status);
}
