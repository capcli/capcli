import { type EngineStoreHandle, createBackupSnapshot, reconcileCellIndexes } from "@capcli/engine";
import type { RegistryJson } from "@capcli/protocol";
import type { ApplyOptions, ApplyResult, PendingApplyRow, PendingApplyStatus } from "./apply.types";
import {
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  evaluateApplyGateMatrixCore,
  executeApplyCutoverCore,
  listPendingAppliesCore,
  managePendingApplyCore,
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
  reconcileCellIndexes(store, bundle.bundle_sha256, []);
  const snap = createBackupSnapshot(store, snapshotDir);
  return executeApplyCutoverCore(store.dbPath, bundle, options, snap.snapshotId);
}

export function resolvePendingApply(store: EngineStoreHandle, pendingId: string, action: "approve" | "reject"): PendingApplyRow {
  return managePendingApplyCore(store.dbPath, pendingId, action);
}

export function listPendingApplies(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return listPendingAppliesCore(store.dbPath, status);
}
