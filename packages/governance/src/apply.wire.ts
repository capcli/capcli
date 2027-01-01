import {
  type EngineStore,
  type MirrorBinding,
  assertAgentIntent,
  assertEnvMatch,
  assertMirrorFreshForWrite,
  countAffectedCells,
  createBackupSnapshot,
  openEngineStore,
  readActiveRegistry,
  readLeasedTurnCount,
  setCutoverLocked,
  shipMirrorForWrite,
  subscribeStoreCommit,
  withTableOwnerDb,
} from "@capcli/engine";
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
  type VaultRef,
  createCapcliError,
} from "@capcli/protocol";
import { type SqliteSession, joinPath, nowMs, sleepMs } from "@capcli/runtime";
import { assertBaseBundleCasCore, assertQueuedApplyQuota, buildApplyDecisionCore, evaluateApplyGateMatrixCore } from "./apply-gate.core.js";
import { promotePublicSdkContracts, writeContractsDts } from "./bundle-fs.wire.js";
import { bundleArtifactsWithSig, loadStagedBundle, materializeStagedBundle, verifyReproveAndSignBundle } from "./bundle.wire.js";
import { type BundleSwapCallback, commitStagedBundleCutover } from "./cutover.wire.js";
import { buildSemanticRiskCardCore, classifyBundleDiffCore, computeChangedCellIdsCore } from "./diff.core.js";
import {
  countPendingAppliesForRoot,
  insertPendingApply,
  listPendingApplies,
  refreshPendingApplyBase,
  transitionPendingApply,
} from "./pending-apply.wire.js";
import { collectPendingUpcasts } from "./upcast.wire.js";
import type { SignedStagedBundle } from "./verify.types.js";

async function drainLeasedTurns(store: EngineStore, timeoutMs: number, startMs: number): Promise<void> {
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

const writePendingApply = async <T>(
  store: EngineStore,
  mirror: MirrorBinding | undefined,
  writeNowMs: number,
  fn: (db: SqliteSession) => T,
): Promise<T> => {
  const lease = await assertMirrorFreshForWrite(store, mirror, writeNowMs);
  const result = withTableOwnerDb(store, "pending_applies", "rw", fn);
  await shipMirrorForWrite(store, mirror, writeNowMs, lease);
  return result;
};

interface StagePendingApplyInput {
  readonly store: EngineStore;
  readonly bundle: SignedStagedBundle;
  readonly env: RuntimeEnv;
  readonly options: ApplyOptions;
  readonly changeClass: ChangeClass;
  readonly riskCard: RiskCard;
  readonly maxPendingApplies: number;
  readonly timeoutMs: number;
  readonly nowMs: number;
  readonly mirror?: MirrorBinding | undefined;
}

async function stagePendingApply(input: StagePendingApplyInput): Promise<ApplyResult> {
  const { store, bundle, env, options, changeClass, riskCard, maxPendingApplies, timeoutMs, nowMs: createdAt, mirror } = input;
  const existing = withTableOwnerDb(store, "pending_applies", "ro", (db) => listPendingApplies(db, "pending")).find(
    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.rootId && item.env === env,
  );
  const outcome = options.stage ? "staged" : "pending_approval";
  if (existing !== undefined) {
    const refreshed =
      existing.base_bundle_sha === (options.baseBundleSha ?? null)
        ? existing
        : await writePendingApply(store, mirror, createdAt, (db) =>
            refreshPendingApplyBase(db, existing.id, options.baseBundleSha ?? null, createdAt),
          );
    return buildApplyDecisionCore({ bundleSha: bundle.bundle_sha256, changeClass, outcome, riskCard, pendingId: refreshed.id });
  }
  assertQueuedApplyQuota(
    withTableOwnerDb(store, "pending_applies", "ro", (db) => countPendingAppliesForRoot(db, options.rootId)),
    maxPendingApplies,
  );
  const stageSnap = createBackupSnapshot(store, options.snapshotDir, createdAt);
  const materialized = materializeStagedBundle(options.bundlesDir, bundle, env);
  if (options.stage) {
    const snapStore = openEngineStore(stageSnap.file_path, { kind: "bootstrap" });
    try {
      await collectPendingUpcasts(snapStore, materialized.bundle_dir, materialized.registry, timeoutMs);
    } finally {
      snapStore.close();
    }
  }
  const pending = await writePendingApply(store, mirror, createdAt, (db) =>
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

type VaultCheckCallback = (refs: readonly VaultRef[]) => Promise<void>;

export async function assertBundleVaultSecretsResolvable(
  bundle: SignedStagedBundle,
  vaultCheck?: VaultCheckCallback | undefined,
  env?: RuntimeEnv | undefined,
): Promise<void> {
  if (bundle.vault_refs.length === 0) return;
  if (vaultCheck === undefined)
    throw createCapcliError({
      code: env === "prod" ? DiagCode.E_MISSING_SECRET : DiagCode.E_CONTRACT_VIOLATION,
      remedy: `bundle vault_refs ${bundle.vault_refs.join(", ")} require an injected vaultCheck checker; wire vault.check through the supervisor into applyBundleCutover/resolveQueuedApply`,
      culprit: "engine",
    });
  await vaultCheck(bundle.vault_refs);
}

function materializeAppliedBundle(options: ApplyOptions, bundle: SignedStagedBundle, env: RuntimeEnv): SignedStagedBundle {
  const materialized = materializeStagedBundle(options.bundlesDir, bundle, env);
  promotePublicSdkContracts(options.bundlesDir, materialized.contracts_dts);
  if (options.worktreeDir !== undefined) writeContractsDts(joinPath(options.worktreeDir, "contracts.d.ts"), materialized.contracts_dts);
  return materialized;
}

interface ApplyBundleSwapSeam {
  readonly bundleSwap?: BundleSwapCallback | undefined;
  readonly direction?: "forward" | "rollback" | undefined;
  readonly vaultCheck?: VaultCheckCallback | undefined;
  readonly mirror?: MirrorBinding | undefined;
}

async function applyBundleCutoverAt(
  store: EngineStore,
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
  if (options.stage || (gate === "confirm" && options.approvePendingId === undefined)) {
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
      mirror: seam.mirror,
    });
  }
  await assertBundleVaultSecretsResolvable(verifiedBundle, seam.vaultCheck, env);
  let snapshotId: string | undefined;
  setCutoverLocked(store, true, startMs);
  try {
    await drainLeasedTurns(store, effectiveLimits.timeout_ms, startMs);
    const materialized = materializeAppliedBundle(options, verifiedBundle, env);
    const { cell_upgrades, signal_upgrades } = await collectPendingUpcasts(
      store,
      materialized.bundle_dir,
      materialized.registry,
      effectiveLimits.timeout_ms,
    );
    snapshotId = createBackupSnapshot(store, options.snapshotDir, startMs).snapshot_id;
    const artifacts = bundleArtifactsWithSig(materialized);
    await commitStagedBundleCutover({
      store,
      staged: materialized,
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades: cell_upgrades,
      signalUpgrades: signal_upgrades,
      approvePendingId: options.approvePendingId,
      artifacts,
      nowMs: startMs,
      bundleSwap: seam.bundleSwap,
      direction: seam.direction,
      mirror: seam.mirror,
    });
  } finally {
    setCutoverLocked(store, false, nowMs());
  }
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
  store: EngineStore,
  bundle: SignedStagedBundle,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits?: SystemLimits,
  seam: ApplyBundleSwapSeam = {},
): Promise<ApplyResult> {
  return applyBundleCutoverAt(store, bundle, prevRegistry, options, limits, nowMs(), seam);
}

type QueuedApplyAction = "approve" | "reject";

interface ResolveQueuedApplyInput extends ApplyBundleSwapSeam {
  readonly store: EngineStore;
  readonly pendingId: string;
  readonly action: QueuedApplyAction;
  readonly principal: Principal;
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly snapshotDir: string;
  readonly limits?: SystemLimits | undefined;
}

export async function resolveQueuedApply(input: ResolveQueuedApplyInput): Promise<ApplyResult> {
  const { store, pendingId, action, principal, stateDir, bundlesDir, snapshotDir, limits, bundleSwap, direction, vaultCheck, mirror } =
    input;
  const startMs = nowMs();
  if (principal !== "human")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "pending apply resolution requires human principal" });
  const existing = withTableOwnerDb(store, "pending_applies", "ro", (db) => listPendingApplies(db, "pending")).find(
    (item) => item.id === pendingId,
  );
  if (existing === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `pending apply ${pendingId} not found` });
  const env = assertEnvMatch(store, existing.env);
  const prevRegistry = readActiveRegistry(store);
  if (action === "reject") {
    const rejected = await writePendingApply(store, mirror, startMs, (db) => transitionPendingApply(db, pendingId, "rejected", startMs));
    return buildApplyDecisionCore({
      bundleSha: rejected.bundle_sha256,
      changeClass: rejected.change_class,
      outcome: "rejected",
      riskCard: { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 0 },
      pendingId: rejected.id,
    });
  }
  const staged = loadStagedBundle(bundlesDir, existing.bundle_sha256, env);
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
    { bundleSwap, direction, vaultCheck, mirror },
  );
}
