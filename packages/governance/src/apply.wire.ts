import {
  type EngineStoreHandle,
  commitAppliedBundle,
  createBackupSnapshot,
  reconcileCellIndexes,
  resolveVaultSecrets,
} from "@capcli/engine";
import { FROZEN_LIMITS, type RegistryJson } from "@capcli/protocol";
import { canonicalizeJcs } from "@capcli/sdk";
import { insertPendingApplyAdapter, nowMsGovAdapter } from "./apply.adapter";
import type { ApplyOptions, ApplyResult, PendingApplyRow, PendingApplyStatus } from "./apply.types";
import {
  buildApplyDecisionCore,
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  evaluateApplyGateMatrixCore,
  executeApplyCutoverCore,
  listPendingAppliesCore,
  resolvePendingApplyCore,
} from "./diff.core";
import type { StagedBundleArtifact } from "./verify.types";

export async function applyBundleCutover(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  snapshotDir: string,
): Promise<ApplyResult> {
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  const gate = evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
  const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, 0);
  createBackupSnapshot(store, snapshotDir);
  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
    reconcileCellIndexes(store, cellId, cellEntry.indexes);
  }
  resolveVaultSecrets([]);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    const pending = insertPendingApplyAdapter(
      store,
      {
        id: bundle.bundle_sha256.slice(0, 12),
        bundle_sha256: bundle.bundle_sha256,
        base_bundle_sha: options.baseBundleSha ?? null,
        env: options.env,
        change_class: changeClass,
        proposed_by: options.proposedBy,
        created_at: nowMsGovAdapter(),
        status: "pending",
      },
      FROZEN_LIMITS.MAX_PENDING_APPLIES,
    );
    return buildApplyDecisionCore(
      bundle.bundle_sha256,
      changeClass,
      options.stageOnly ? "staged" : "pending_approval",
      riskCard,
      pending.id,
    );
  }
  commitAppliedBundle(store, {
    bundle_sha256: bundle.bundle_sha256,
    registry_json: canonicalizeJcs({ bundle_sha256: bundle.bundle_sha256 }),
    contracts_dts: bundle.contracts_dts,
    artifacts_zst: new Uint8Array(),
  });
  return executeApplyCutoverCore(bundle);
}

export async function resolvePendingApply(
  _store: EngineStoreHandle,
  pendingId: string,
  action: "approve" | "reject",
  _snapshotDir: string,
): Promise<ApplyResult> {
  const row = resolvePendingApplyCore(pendingId, action);
  const riskCard = buildSemanticRiskCardCore(null, { bundle_sha256: row.bundle_sha256, cells: {}, views: {}, resources: [] }, 0);
  return buildApplyDecisionCore(row.bundle_sha256, row.change_class, action === "approve" ? "applied" : "rejected", riskCard, row.id);
}

export function listPendingApplies(_store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return listPendingAppliesCore(status);
}
