import {
  assertAgentIntent,
  assertEnvMatch,
  commitCutoverFullAtomic,
  compressBundleCells,
  countAffectedCellsAdapter,
  countPendingAppliesForRootAdapter,
  createBackupSnapshot,
  insertPendingApplyAdapter,
  listPendingAppliesAdapter as listPendingAppliesStore,
  nowMsAdapter,
  openEngineStore,
  readActiveBundle,
  readLeasedTurnCountAdapter,
  resolveVaultSecrets,
  setCutoverLockedAdapter,
  sleepMsAdapter,
  updatePendingApplyStatusAdapter,
} from "@capcli/engine";
import {
  type ApplyOptions,
  type ApplyResult,
  type ChangeClass,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  type StagedBundleArtifact,
  type SystemLimits,
  createCapcliError,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
import {
  assertBaseBundleCasCore,
  assertPendingApplyQuotaCore,
  buildApplyDecisionCore,
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  computeChangedCellIdsCore,
  evaluateApplyGateMatrixCore,
} from "./diff.core";
import { collectPendingUpcasts } from "./upcast.wire";
import { parseRegistryJson } from "./registry-json.core";
import { materializeBundleDirAdapter, promotePublicSdkContractsAdapter, readStagedBundleDirAdapter, writeContractsDtsAdapter } from "./bundle-fs.adapter";

export function listPendingApplies(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return listPendingAppliesStore(store, status);
}

async function drainLeasedTurns(store: EngineStoreHandle): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    if (readLeasedTurnCountAdapter(store) === 0) return;
    await sleepMsAdapter(50);
  }
  throw createCapcliError("E_TXN_TIMEOUT", "leased turns active during cutover; retry cutover", "engine");
}

async function stagePendingApply(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  env: RuntimeEnv,
  options: ApplyOptions,
  changeClass: ChangeClass,
  riskCard: RiskCard,
  maxPendingApplies: number,
  timeoutMs: number,
): Promise<ApplyResult> {
  const existing = listPendingAppliesStore(store, "pending").find(
    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.rootId && item.env === env,
  );
  if (existing !== undefined) {
    return buildApplyDecisionCore(
      bundle.bundle_sha256,
      changeClass,
      options.stageOnly ? "staged" : "pending_approval",
      riskCard,
      existing.id,
    );
  }
  assertPendingApplyQuotaCore(countPendingAppliesForRootAdapter(store, options.rootId), maxPendingApplies);
  const createdAt = nowMsAdapter();
  const stageSnap = createBackupSnapshot(store, options.snapshotDir);
  materializeBundleDirAdapter(options.bundlesDir, bundle);
  if (options.stageOnly) {
    const snapStore = openEngineStore(stageSnap.filePath);
    try {
      await collectPendingUpcasts(snapStore, bundle.bundle_dir, bundle.registry, timeoutMs);
    } finally {
      snapStore.close();
    }
  }
  const pending = insertPendingApplyAdapter(
    store,
    {
      id: `${bundle.bundle_sha256}_${options.rootId}_${env}`,
      root_id: options.rootId,
      bundle_sha256: bundle.bundle_sha256,
      base_bundle_sha: options.baseBundleSha ?? null,
      env,
      change_class: changeClass,
      proposed_by: options.proposedBy,
      created_at: createdAt,
      status: "pending",
    },
    createdAt,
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
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): Promise<ApplyResult> {
  const env = assertEnvMatch(store, options.env);
  assertAgentIntent(options.principal, env, options.intent);
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
  const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies, limits.timeout_ms);
  }
  if (bundle.vault_refs.length > 0) resolveVaultSecrets(bundle.vault_refs, options.stateDir);
  let snapshotId: string | undefined;
  const nowMs = nowMsAdapter();
  setCutoverLockedAdapter(store, true, nowMs);
  try {
    await drainLeasedTurns(store);
    const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
    snapshotId = createBackupSnapshot(store, options.snapshotDir).snapshotId;
    commitCutoverFullAtomic(store, {
      bundle: {
        bundle_sha256: bundle.bundle_sha256,
        registry_json: canonicalizeJcs(assertStrictJcs(bundle.registry)),
        contracts_dts: bundle.contracts_dts,
        artifacts_zst: compressBundleCells(bundle.cell_js_files),
      },
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades,
      signalUpgrades,
      cellIndexes: Object.fromEntries(
        Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes]),
      ),
      ...(options.approvePendingId !== undefined ? { approvePendingId: options.approvePendingId } : {}),
      nowMs,
    });
  } finally {
    setCutoverLockedAdapter(store, false, nowMsAdapter());
  }
  materializeBundleDirAdapter(options.bundlesDir, bundle);
  promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
  if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "applied", riskCard, options.approvePendingId, snapshotId);
}

export async function resolvePendingApply(
  store: EngineStoreHandle,
  pendingId: string,
  action: "approve" | "reject",
  principal: Principal,
  stateDir: string,
  bundlesDir: string,
  snapshotDir: string,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): Promise<ApplyResult> {
  if (principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "pending apply resolution requires human principal");
  const existing = listPendingAppliesStore(store, "pending").find((item) => item.id === pendingId);
  if (existing === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not found`);
  assertEnvMatch(store, existing.env);
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
  const staged = readStagedBundleDirAdapter(bundlesDir, existing.bundle_sha256);
  if (action === "reject") {
    const rejected = updatePendingApplyStatusAdapter(store, pendingId, "rejected", nowMsAdapter());
    return buildApplyDecisionCore(
      rejected.bundle_sha256,
      rejected.change_class,
      "rejected",
      buildSemanticRiskCardCore(prevRegistry, staged.registry, 0),
      rejected.id,
    );
  }
  return applyBundleCutover(
    store,
    staged,
    prevRegistry,
    {
      env: existing.env,
      principal,
      rootId: existing.root_id,
      proposedBy: existing.proposed_by,
      baseBundleSha: existing.base_bundle_sha,
      approvePendingId: existing.id,
      stateDir,
      bundlesDir,
      snapshotDir,
    },
    limits,
  );
}
