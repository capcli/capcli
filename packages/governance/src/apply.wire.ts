import {
  assertAgentIntent,
  assertEnvMatch,
  countAffectedCells,
  createBackupSnapshot,
  openEngineStore,
  parseRegistryJsonCore,
  readActiveBundle,
  readLeasedTurnCount,
  setCutoverLocked,
  subscribeStoreCommit,
  syncInstanceConfigFromFile,
  withEngineDb,
} from "@capcli/engine";
import { createVaultCacheCore, resolveVaultSecrets } from "@capcli/io-server";
import {
  type ApplyOptions,
  type ApplyResult,
  type ChangeClass,
  DiagCode,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  type SystemLimits,
  createCapcliError,
  decodeUtf8Lossy,
} from "@capcli/protocol";
import { join, nowMs, sleepMs } from "@capcli/runtime";
import { assertBaseBundleCasCore, assertQueuedApplyQuota, buildApplyDecisionCore, evaluateApplyGateMatrixCore } from "./apply-gate.core.js";
import { promotePublicSdkContracts, writeContractsDts } from "./bundle-fs.wire.js";
import { bundleArtifactsWithSig, loadStagedBundle, materializeStagedBundle, verifyReproveAndSignBundle } from "./bundle.wire.js";
import { type BundleSwapCallback, commitStagedBundleCutoverViaSwap } from "./cutover.wire.js";
import { buildSemanticRiskCardCore, classifyBundleDiffCore, computeChangedCellIdsCore } from "./diff.core.js";
import type { GovernanceStore } from "./engine-store.wire.js";
import { countPendingAppliesForRoot, insertPendingApply, listPendingApplies, transitionPendingApply } from "./pending-apply.repo.js";
import { collectPendingUpcasts } from "./upcast.wire.js";
import type { SignedStagedBundle } from "./verify.types.js";

/**
 * Drain leased turns before cutover. Wakes on engine commit notifications
 * (in-flight turn end notifies) with a safety re-check timer for
 * cross-process lease releases, against an explicit deadline.
 */
async function drainLeasedTurns(store: GovernanceStore, timeoutMs: number, startMs: number): Promise<void> {
  const deadline = startMs + timeoutMs;
  for (;;) {
    if (readLeasedTurnCount(store) === 0) return;
    const remaining = deadline - nowMs();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) => {
      const unsubscribe = subscribeStoreCommit(store, () => {
        unsubscribe();
        resolve();
      });
      void sleepMs(Math.min(50, remaining)).then(() => {
        unsubscribe();
        resolve();
      });
    });
  }
  throw createCapcliError({ code: DiagCode.E_TXN_TIMEOUT, remedy: "leased turns active during cutover; retry cutover", culprit: "engine" });
}

interface StagePendingApplyInput {
  readonly store: GovernanceStore;
  readonly bundle: SignedStagedBundle;
  readonly env: RuntimeEnv;
  readonly options: ApplyOptions;
  readonly changeClass: ChangeClass;
  readonly riskCard: RiskCard;
  readonly maxPendingApplies: number;
  readonly timeoutMs: number;
  readonly nowMs: number;
}

async function stagePendingApply(input: StagePendingApplyInput): Promise<ApplyResult> {
  const { store, bundle, env, options, changeClass, riskCard, maxPendingApplies, timeoutMs, nowMs: createdAt } = input;
  const existing = withEngineDb(store, "ro", (db) => listPendingApplies(db, "pending")).find(
    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.rootId && item.env === env,
  );
  const outcome = options.stageOnly ? "staged" : "pending_approval";
  if (existing !== undefined)
    return buildApplyDecisionCore({ bundleSha: bundle.bundle_sha256, changeClass, outcome, riskCard, pendingId: existing.id });
  assertQueuedApplyQuota(
    withEngineDb(store, "ro", (db) => countPendingAppliesForRoot(db, options.rootId)),
    maxPendingApplies,
  );
  const stageSnap = createBackupSnapshot(store, options.snapshotDir, createdAt);
  materializeStagedBundle(options.bundlesDir, bundle);
  if (options.stageOnly) {
    const snapStore = openEngineStore({ dbPath: stageSnap.file_path, policy: { kind: "bootstrap" } });
    try {
      await collectPendingUpcasts(snapStore, bundle.bundle_dir, bundle.registry, timeoutMs);
    } finally {
      snapStore.close();
    }
  }
  const pending = withEngineDb(store, "rw", (db) =>
    insertPendingApply(
      db,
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
    ),
  );
  return buildApplyDecisionCore({
    bundleSha: bundle.bundle_sha256,
    changeClass,
    outcome,
    riskCard,
    pendingId: pending.id,
    snapshotId: stageSnap.snapshot_id,
  });
}

/**
 * Every vault ref in the bundle must resolve BEFORE the cutover commit moves
 * active_bundle_sha. Exported for the ordering proof test.
 */
export function assertBundleVaultSecretsResolvable(store: GovernanceStore, bundle: SignedStagedBundle, stateDir: string): void {
  if (bundle.vault_refs.length === 0) return;
  const config = syncInstanceConfigFromFile(store, stateDir);
  resolveVaultSecrets(bundle.vault_refs, stateDir, { backend: config.vault.backend }, createVaultCacheCore());
}

function materializeAppliedBundle(options: ApplyOptions, bundle: SignedStagedBundle): void {
  materializeStagedBundle(options.bundlesDir, bundle);
  promotePublicSdkContracts(options.bundlesDir, bundle.contracts_dts);
  if (options.worktreeDir !== undefined) writeContractsDts(join(options.worktreeDir, "contracts.d.ts"), bundle.contracts_dts);
}

export interface ApplyBundleSwapSeam {
  readonly bundleSwap?: BundleSwapCallback | undefined;
  readonly direction?: "forward" | "rollback" | undefined;
}

async function applyBundleCutoverAt(
  store: GovernanceStore,
  bundle: SignedStagedBundle,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits: SystemLimits | undefined,
  startMs: number,
  seam: ApplyBundleSwapSeam = {},
): Promise<ApplyResult> {
  const env = assertEnvMatch(store, options.env);
  const verifiedBundle = verifyReproveAndSignBundle(bundle, options, env);
  assertAgentIntent(options.principal, env, options.intent);
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
  const effectiveLimits = limits ?? prevRegistry?.limits ?? verifiedBundle.registry.limits;
  const changeClass = classifyBundleDiffCore(prevRegistry, verifiedBundle.registry);
  const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, verifiedBundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, verifiedBundle.registry, affectedCells);
  const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    return stagePendingApply({
      store,
      bundle: verifiedBundle,
      env,
      options,
      changeClass,
      riskCard,
      maxPendingApplies: effectiveLimits.max_pending_applies,
      timeoutMs: effectiveLimits.timeout_ms,
      nowMs: startMs,
    });
  }
  // Strictly before cutover lock/commit: an unresolvable vault ref must fail
  // while active_bundle_sha still points at the previous bundle.
  assertBundleVaultSecretsResolvable(store, verifiedBundle, options.stateDir);
  let snapshotId: string | undefined;
  setCutoverLocked(store, true, startMs);
  try {
    await drainLeasedTurns(store, effectiveLimits.timeout_ms, startMs);
    const { cell_upgrades, signal_upgrades } = await collectPendingUpcasts(
      store,
      verifiedBundle.bundle_dir,
      verifiedBundle.registry,
      effectiveLimits.timeout_ms,
    );
    snapshotId = createBackupSnapshot(store, options.snapshotDir, startMs).snapshot_id;
    const artifacts = bundleArtifactsWithSig(verifiedBundle);
    // Cutover lock is held across the whole bundle.swap seam: reads stay
    // quiesced inside the callback until it settles on the new bundle.
    await commitStagedBundleCutoverViaSwap({
      store,
      staged: verifiedBundle,
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades: cell_upgrades,
      signalUpgrades: signal_upgrades,
      approvePendingId: options.approvePendingId,
      artifacts,
      registryJson: decodeUtf8Lossy(artifacts["registry.json"] ?? new Uint8Array()),
      nowMs: startMs,
      bundleSwap: seam.bundleSwap,
      direction: seam.direction,
    });
  } finally {
    setCutoverLocked(store, false, nowMs());
  }
  materializeAppliedBundle(options, verifiedBundle);
  return buildApplyDecisionCore({
    bundleSha: verifiedBundle.bundle_sha256,
    changeClass,
    outcome: "applied",
    riskCard,
    pendingId: options.approvePendingId,
    snapshotId,
  });
}

export async function applyBundleCutover(
  store: GovernanceStore,
  bundle: SignedStagedBundle,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits?: SystemLimits,
  seam: ApplyBundleSwapSeam = {},
): Promise<ApplyResult> {
  return applyBundleCutoverAt(store, bundle, prevRegistry, options, limits, nowMs(), seam);
}

export type QueuedApplyAction = "approve" | "reject";

export interface ResolveQueuedApplyInput {
  readonly store: GovernanceStore;
  readonly pendingId: string;
  readonly action: QueuedApplyAction;
  readonly principal: Principal;
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly snapshotDir: string;
  readonly limits?: SystemLimits | undefined;
  readonly bundleSwap?: BundleSwapCallback | undefined;
  readonly direction?: "forward" | "rollback" | undefined;
}

export async function resolveQueuedApply(input: ResolveQueuedApplyInput): Promise<ApplyResult> {
  const { store, pendingId, action, principal, stateDir, bundlesDir, snapshotDir, limits, bundleSwap, direction } = input;
  const startMs = nowMs();
  if (principal !== "human")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "pending apply resolution requires human principal" });
  const existing = withEngineDb(store, "ro", (db) => listPendingApplies(db, "pending")).find((item) => item.id === pendingId);
  if (existing === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `pending apply ${pendingId} not found` });
  assertEnvMatch(store, existing.env);
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  if (action === "reject") {
    const rejected = withEngineDb(store, "rw", (db) => transitionPendingApply(db, pendingId, "rejected", startMs));
    return buildApplyDecisionCore({
      bundleSha: rejected.bundle_sha256,
      changeClass: rejected.change_class,
      outcome: "rejected",
      riskCard: { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 0 },
      pendingId: rejected.id,
    });
  }
  const staged = loadStagedBundle(bundlesDir, existing.bundle_sha256, parseRegistryJsonCore);
  return applyBundleCutoverAt(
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
    startMs,
    { bundleSwap, direction },
  );
}
