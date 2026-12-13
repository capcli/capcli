import {
  type ApplyOptions,
  type ApplyResult,
  type ChangeClass,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryJson,
  type RiskCard,
  type StagedBundleArtifact,
  createCapcliError,
} from "@capcli/contracts";
import {
  type CellStateUpgrade,
  type SignalPayloadUpgrade,
  commitCutoverAtomic,
  compressBundleCells,
  countAffectedCells,
  createBackupSnapshot,
  insertPendingApply,
  listPendingApplies,
  readAppliedBundle,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  reconcileCellIndexes,
  resolveVaultSecrets,
  runColdUpcastWorker,
  updatePendingApplyStatus,
} from "@capcli/engine";
import { canonicalizeJcs, parseJcs, toJcsValue } from "@capcli/sdk";
import { parseRegistryJson } from "./bundle.wire";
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
  readStagedBundleDirAdapter,
  writeWorktreeContractsDtsAdapter,
} from "./verify.adapter";
import { extractTargetCellAndMessageCore } from "./verify.core";

async function collectCutoverUpgrades(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
  const cellUpgrades: CellStateUpgrade[] = [];
  for (const row of readPendingUpcastCells(store)) {
    const targetCell = bundle.registry.cells[row.cellType];
    if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
    const res = await runColdUpcastWorker(
      bundle.staging_dir,
      { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
      FROZEN_LIMITS.TIMEOUT_MS,
    );
    cellUpgrades.push({
      cellType: row.cellType,
      scopeKey: row.scopeKey,
      partitionKey: row.partitionKey,
      expectedEpoch: row.stateEpoch,
      toSchemaVer: targetCell.schema_ver,
      nextJsonState: canonicalizeJcs(res.value),
    });
  }
  const signalUpgrades: SignalPayloadUpgrade[] = [];
  for (const sig of readPendingUpcastSignals(store)) {
    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
    const targetCell = bundle.registry.cells[cellId];
    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) continue;
    const res = await runColdUpcastWorker(
      bundle.staging_dir,
      { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
      FROZEN_LIMITS.TIMEOUT_MS,
    );
    signalUpgrades.push({
      signalId: sig.signalId,
      toSchemaVer: targetCell.schema_ver,
      nextPayloadRef: canonicalizeJcs(res.value),
    });
  }
  return { cellUpgrades, signalUpgrades };
}

function stagePendingApply(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  options: ApplyOptions,
  changeClass: ChangeClass,
  riskCard: RiskCard,
): ApplyResult {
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
    return stagePendingApply(store, bundle, options, changeClass, riskCard);
  }
  resolveVaultSecrets(bundle.vault_refs);
  const snap = createBackupSnapshot(store, options.snapshotDir);
  const { cellUpgrades, signalUpgrades } = await collectCutoverUpgrades(store, bundle);
  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
    reconcileCellIndexes(store, cellId, cellEntry.indexes);
  }
  commitCutoverAtomic(store, {
    bundle: {
      bundle_sha256: bundle.bundle_sha256,
      registry_json: canonicalizeJcs(toJcsValue(bundle.registry)),
      contracts_dts: bundle.contracts_dts,
      artifacts_zst: compressBundleCells(bundle.cell_js_files),
    },
    expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
    cellUpgrades,
    signalUpgrades,
    writeSeqDelta: 1,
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
  const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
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
