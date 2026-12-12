import {
  type EngineStoreHandle,
  applyUpcastBatch,
  commitAppliedBundle,
  compressBundleCells,
  countAffectedCells,
  createBackupSnapshot,
  insertPendingApply,
  listPendingApplies,
  readAppliedBundle,
  reconcileCellIndexes,
  resolveVaultSecrets,
  runColdUpcastWorker,
  updatePendingApplyStatus,
} from "@capcli/engine";
import { FROZEN_LIMITS, type RegistryJson, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs, toJcsValue } from "@capcli/sdk";
import type { ApplyOptions, ApplyResult } from "./apply.types";
import { parseRegistryJsonCore } from "./contracts.core";
import {
  assertApplyIntentCore,
  assertBaseBundleCasCore,
  buildApplyDecisionCore,
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  computeChangedCellIdsCore,
  evaluateApplyGateMatrixCore,
} from "./diff.core";
import {
  materializeBundleDirAdapter,
  nowMsGovAdapter,
  readSnapshotPendingRowsAdapter,
  readStagedBundleDirAdapter,
  writeWorktreeContractsDtsAdapter,
} from "./verify.adapter";
import type { StagedBundleArtifact } from "./verify.types";

async function runCutoverUpcasters(store: EngineStoreHandle, bundle: StagedBundleArtifact): Promise<void> {
  const grouped = new Map<string, Record<string, string>>();
  for (const row of readSnapshotPendingRowsAdapter(store)) {
    const targetCell = bundle.registry.cells[row.cellType];
    if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
    const res = await runColdUpcastWorker(
      bundle.staging_dir,
      { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
      FROZEN_LIMITS.TIMEOUT_MS,
    );
    const bucket = grouped.get(row.cellType) ?? {};
    bucket[row.partitionKey] = canonicalizeJcs(res.value);
    grouped.set(row.cellType, bucket);
  }
  for (const [cellId, upgraded] of grouped) applyUpcastBatch(store, cellId, upgraded);
}

export async function applyBundleCutover(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
): Promise<ApplyResult> {
  assertApplyIntentCore(options.principal, options.intent);
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  const gate = evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
  const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    const stageSnap = createBackupSnapshot(store, options.snapshotDir);
    materializeBundleDirAdapter(options.bundlesDir, bundle);
    const pending = insertPendingApply(
      store,
      {
        id: bundle.bundle_sha256.slice(0, 12),
        root_id: options.rootId,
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
  resolveVaultSecrets(bundle.vault_refs);
  const snap = createBackupSnapshot(store, options.snapshotDir);
  await runCutoverUpcasters(store, bundle);
  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
    reconcileCellIndexes(store, cellId, cellEntry.indexes);
  }
  commitAppliedBundle(store, {
    bundle_sha256: bundle.bundle_sha256,
    registry_json: canonicalizeJcs(toJcsValue(bundle.registry)),
    contracts_dts: bundle.contracts_dts,
    artifacts_zst: compressBundleCells(bundle.cell_js_files),
  });
  materializeBundleDirAdapter(options.bundlesDir, bundle);
  if (options.worktreeDir !== undefined) writeWorktreeContractsDtsAdapter(options.worktreeDir, bundle.contracts_dts);
  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "applied", riskCard, options.approvePendingId, snap.snapshotId);
}

export async function resolvePendingApply(
  store: EngineStoreHandle,
  pendingId: string,
  action: "approve" | "reject",
  bundlesDir: string,
  snapshotDir: string,
): Promise<ApplyResult> {
  const existing = listPendingApplies(store, "pending").find((item) => item.id === pendingId);
  if (existing === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not found`);
  const prevBundle = existing.base_bundle_sha !== null ? readAppliedBundle(store, existing.base_bundle_sha) : null;
  const prevRegistry = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const staged = readStagedBundleDirAdapter(bundlesDir, existing.bundle_sha256);
  if (action === "reject") {
    const rejected = updatePendingApplyStatus(store, pendingId, "rejected");
    return buildApplyDecisionCore(
      rejected.bundle_sha256,
      rejected.change_class,
      "rejected",
      buildSemanticRiskCardCore(prevRegistry, staged.registry, 0),
      rejected.id,
    );
  }
  const result = await applyBundleCutover(store, staged, prevRegistry, {
    env: existing.env,
    principal: "human",
    rootId: existing.root_id,
    proposedBy: existing.proposed_by,
    baseBundleSha: existing.base_bundle_sha ?? undefined,
    approvePendingId: existing.id,
    bundlesDir,
    snapshotDir,
  });
  updatePendingApplyStatus(store, pendingId, "approved");
  return result;
}
