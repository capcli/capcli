import {
  assertAgentIntent,
  assertEnvMatch,
  commitCutoverFullAtomic,
  compressBundleCells,
  countAffectedCells,
  countPendingAppliesForRoot,
  createBackupSnapshot,
  insertPendingApply,
  listPendingAppliesRows,
  openEngineStore,
  parseRegistryJson,
  readActiveBundle,
  readLeasedTurnCount,
  resolveVaultSecrets,
  setCutoverLocked,
  syncVaultBackendFromInstanceFile,
  updatePendingApplyStatus,
} from "@capcli/engine";
import { DiagCode, decodeUtf8Lossy, fromEntries, objectEntries } from "@capcli/protocol";
import {
  type ApplyOptions,
  type ApplyResult,
  type ChangeClass,
  type EngineStoreHandle,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  type StagedBundleArtifact,
  type SystemLimits,
  createCapcliError,
} from "@capcli/protocol";
import { nowMs, sleepMs } from "@capcli/runtime";
import { bundleArtifactsWithSig, verifyReproveAndSignBundle } from "./apply-sign.wire.js";
import { promotePublicSdkContractsAdapter, writeContractsDtsAdapter } from "./bundle-fs.adapter.js";
import { loadStagedBundle, materializeStagedBundle } from "./bundle.wire.js";
import {
  assertBaseBundleCasCore,
  assertQueuedApplyQuota,
  buildApplyDecisionCore,
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  computeChangedCellIdsCore,
  evaluateApplyGateMatrixCore,
} from "./diff.core.js";
import { collectPendingUpcasts } from "./upcast.wire.js";
export const listQueuedApplies: typeof listPendingAppliesRows = listPendingAppliesRows;
async function drainLeasedTurns(store: EngineStoreHandle, timeoutMs: number): Promise<void> {
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / 50));
  for (let i = 0; i < maxPolls; i += 1) {
    if (readLeasedTurnCount(store) === 0) return;
    await sleepMs(50);
  }
  throw createCapcliError({ code: DiagCode.E_TXN_TIMEOUT, remedy: "leased turns active during cutover; retry cutover", culprit: "engine" });
}

interface StagePendingApplyInput {
  readonly store: EngineStoreHandle;
  readonly bundle: StagedBundleArtifact;
  readonly env: RuntimeEnv;
  readonly options: ApplyOptions;
  readonly changeClass: ChangeClass;
  readonly riskCard: RiskCard;
  readonly maxPendingApplies: number;
  readonly timeoutMs: number;
}

async function stagePendingApply(input: StagePendingApplyInput): Promise<ApplyResult> {
  const { store, bundle, env, options, changeClass, riskCard, maxPendingApplies, timeoutMs } = input;
  const existing = listPendingAppliesRows(store, "pending").find(
    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.rootId && item.env === env,
  );
  const outcome = options.stageOnly ? "staged" : "pending_approval";
  if (existing !== undefined)
    return buildApplyDecisionCore({ bundleSha: bundle.bundle_sha256, changeClass, outcome, riskCard, pendingId: existing.id });
  assertQueuedApplyQuota(countPendingAppliesForRoot(store, options.rootId), maxPendingApplies);
  const createdAt = nowMs();
  const stageSnap = createBackupSnapshot(store, options.snapshotDir);
  materializeStagedBundle(options.bundlesDir, bundle);
  if (options.stageOnly) {
    const snapStore = openEngineStore(stageSnap.filePath);
    try {
      await collectPendingUpcasts(snapStore, bundle.bundle_dir, bundle.registry, timeoutMs);
    } finally {
      snapStore.close();
    }
  }
  const pending = insertPendingApply(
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
  return buildApplyDecisionCore({
    bundleSha: bundle.bundle_sha256,
    changeClass,
    outcome,
    riskCard,
    pendingId: pending.id,
    snapshotId: stageSnap.snapshotId,
  });
}

function assertBundleVaultSecretsResolvable(store: EngineStoreHandle, bundle: StagedBundleArtifact, stateDir: string): void {
  if (bundle.vault_refs.length === 0) return;
  const config = syncVaultBackendFromInstanceFile(store, stateDir);
  resolveVaultSecrets(bundle.vault_refs, stateDir, nowMs(), { backend: config.vault.backend });
}

function materializeAppliedBundle(options: ApplyOptions, bundle: StagedBundleArtifact): void {
  materializeStagedBundle(options.bundlesDir, bundle);
  promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
  if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
}

export async function applyBundleCutover(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits?: SystemLimits,
): Promise<ApplyResult> {
  const env = assertEnvMatch(store, options.env);
  verifyReproveAndSignBundle(bundle, options, env);
  assertAgentIntent(options.principal, env, options.intent);
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
  const effectiveLimits = limits ?? prevRegistry?.limits ?? bundle.registry.limits;
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
  const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    return stagePendingApply({
      store,
      bundle,
      env,
      options,
      changeClass,
      riskCard,
      maxPendingApplies: effectiveLimits.max_pending_applies,
      timeoutMs: effectiveLimits.timeout_ms,
    });
  }
  assertBundleVaultSecretsResolvable(store, bundle, options.stateDir);
  let snapshotId: string | undefined;
  const lockedAt = nowMs();
  setCutoverLocked(store, true, lockedAt);
  try {
    await drainLeasedTurns(store, effectiveLimits.timeout_ms);
    const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(
      store,
      bundle.bundle_dir,
      bundle.registry,
      effectiveLimits.timeout_ms,
    );
    snapshotId = createBackupSnapshot(store, options.snapshotDir).snapshotId;
    commitCutoverFullAtomic(store, {
      bundle: {
        bundle_sha256: bundle.bundle_sha256,
        registry_json: decodeUtf8Lossy(bundleArtifactsWithSig(bundle)["registry.json"] ?? new Uint8Array()),
        contracts_dts: bundle.contracts_dts,
        artifacts_zst: compressBundleCells(bundleArtifactsWithSig(bundle)),
      },
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades,
      signalUpgrades,
      cellIndexes: fromEntries(objectEntries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
      cellSchemaVers: fromEntries(objectEntries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver])),
      maxIndexes: bundle.registry.limits.max_indexes,
      ...(options.approvePendingId !== undefined ? { approvePendingId: options.approvePendingId } : {}),
      nowMs: lockedAt,
    });
  } finally {
    setCutoverLocked(store, false, nowMs());
  }
  materializeAppliedBundle(options, bundle);
  return buildApplyDecisionCore({
    bundleSha: bundle.bundle_sha256,
    changeClass,
    outcome: "applied",
    riskCard,
    pendingId: options.approvePendingId,
    snapshotId,
  });
}

export interface ResolveQueuedApplyInput {
  readonly store: EngineStoreHandle;
  readonly pendingId: string;
  readonly action: "approve" | "reject";
  readonly principal: Principal;
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly snapshotDir: string;
  readonly limits?: SystemLimits | undefined;
}

export async function resolveQueuedApply(input: ResolveQueuedApplyInput): Promise<ApplyResult> {
  const { store, pendingId, action, principal, stateDir, bundlesDir, snapshotDir, limits } = input;
  if (principal !== "human")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "pending apply resolution requires human principal" });
  const existing = listPendingAppliesRows(store, "pending").find((item) => item.id === pendingId);
  if (existing === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `pending apply ${pendingId} not found` });
  assertEnvMatch(store, existing.env);
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
  if (action === "reject") {
    const rejected = updatePendingApplyStatus(store, pendingId, "rejected");
    return buildApplyDecisionCore({
      bundleSha: rejected.bundle_sha256,
      changeClass: rejected.change_class,
      outcome: "rejected",
      riskCard: { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 0 },
      pendingId: rejected.id,
    });
  }
  const staged = loadStagedBundle(bundlesDir, existing.bundle_sha256);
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
