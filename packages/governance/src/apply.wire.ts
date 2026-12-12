import {
  type EngineStoreHandle,
  commitAppliedBundle,
  createBackupSnapshot,
  readAppliedBundle,
  reconcileCellIndexes,
  resolveVaultSecrets,
} from "@capcli/engine";
import { FROZEN_LIMITS, type JcsValue, type RegistryJson } from "@capcli/protocol";
import { canonicalizeJcs, toJcsValue } from "@capcli/sdk";
import {
  compressArtifactsZstAdapter,
  countAffectedCellsAdapter,
  insertPendingApplyAdapter,
  listPendingAppliesAdapter,
  nowMsGovAdapter,
  readStagedBundleAdapter,
  updatePendingApplyStatusAdapter,
} from "./apply.adapter";
import type { ApplyOptions, ApplyResult, PendingApplyRow, PendingApplyStatus } from "./apply.types";
import { parseRegistryJsonCore } from "./contracts.core";
import {
  assertBaseBundleCasCore,
  buildApplyDecisionCore,
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  computeChangedCellIdsCore,
  evaluateApplyGateMatrixCore,
} from "./diff.core";
import type { StagedBundleArtifact } from "./verify.types";

function canonicalizeRegistryJcs(registry: RegistryJson): string {
  const out: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(registry)) out[k] = toJcsValue(v);
  return canonicalizeJcs(out);
}

export async function applyBundleCutover(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  snapshotDir: string,
): Promise<ApplyResult> {
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  const gate = evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
  const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    const stageSnap = createBackupSnapshot(store, snapshotDir);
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
      stageSnap.snapshotId,
    );
  }
  const snap = createBackupSnapshot(store, snapshotDir);
  resolveVaultSecrets(bundle.vault_refs);
  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
    reconcileCellIndexes(store, cellId, cellEntry.indexes);
  }
  commitAppliedBundle(store, {
    bundle_sha256: bundle.bundle_sha256,
    registry_json: canonicalizeRegistryJcs(bundle.registry),
    contracts_dts: bundle.contracts_dts,
    artifacts_zst: compressArtifactsZstAdapter(bundle.cell_js_files),
  });
  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "applied", riskCard, options.approvePendingId, snap.snapshotId);
}

export async function resolvePendingApply(
  store: EngineStoreHandle,
  pendingId: string,
  action: "approve" | "reject",
  snapshotDir: string,
): Promise<ApplyResult> {
  const row = updatePendingApplyStatusAdapter(store, pendingId, action === "approve" ? "approved" : "rejected");
  const prevBundle = row.base_bundle_sha !== null ? readAppliedBundle(store, row.base_bundle_sha) : null;
  const prevRegistry = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const staged = readStagedBundleAdapter(store, row.bundle_sha256);
  if (action === "reject") {
    const riskCard = buildSemanticRiskCardCore(prevRegistry, staged.registry, 0);
    return buildApplyDecisionCore(row.bundle_sha256, row.change_class, "rejected", riskCard, row.id);
  }
  return applyBundleCutover(
    store,
    staged,
    prevRegistry,
    {
      env: row.env,
      principal: "human",
      proposedBy: row.proposed_by,
      baseBundleSha: row.base_bundle_sha ?? undefined,
      approvePendingId: row.id,
    },
    snapshotDir,
  );
}

export function listPendingApplies(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return listPendingAppliesAdapter(store, status);
}
