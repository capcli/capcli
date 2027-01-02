import {
  type CutoverCommitResult,
  type EngineStore,
  type MirrorBinding,
  assertAgentIntent,
  assertEnvMatch,
  assertMirrorFreshForWrite,
  cellWorkerPath,
  commitCutoverAtomic,
  compressBundleCells,
  countAffectedCells,
  createBackupSnapshot,
  governanceSnapshotWorkerOpts,
  openEngineStore,
  pendingApplies,
  readActiveRegistry,
  readLeasedTurnCount,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  runColdUpcastWorker,
  setCutoverLocked,
  shipMirrorForWrite,
  waitForCondition,
} from "@capcli/engine";
import {
  type ApplyOptions,
  type ApplyResult,
  type CellStateUpgrade,
  type ChangeClass,
  DiagCode,
  FROZEN_LIMITS,
  type FullCutoverCommitInput,
  type Principal,
  type QueuedApplyRow,
  type QueuedApplyStatus,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  type SignalPayloadUpgrade,
  type StagedBundleArtifact,
  type SystemLimits,
  type VaultRef,
  canonicalizeJcs,
  createCapcliError,
  failCore,
  fromEntries,
  objectEntries,
  optField,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { createSemaphore, joinPath, nowMs, sha256Hex } from "@capcli/runtime";
import {
  bundleArtifactsWithSig,
  loadStagedBundle,
  materializeStagedBundle,
  promotePublicSdkContracts,
  verifyAndSignBundle,
  writeContractsDts,
} from "./bundle.wire.js";
import { buildSemanticRiskCardCore, classifyBundleDiffCore, computeChangedCellIdsCore } from "./diff.core.js";
import type { SignedStagedBundle } from "./verify.types.js";

type ApplyGateDecision = "auto" | "confirm";

export function assertBaseBundleCasCore(actualBaseSha: string | null, expected_base_sha: string | null | undefined): void {
  if (expected_base_sha !== undefined && actualBaseSha !== expected_base_sha) {
    failCore(
      DiagCode.E_CAS_DRIFT,
      `active bundle ${actualBaseSha ?? "none"} drifted from expected ${expected_base_sha ?? "none"}`,
      "caller",
    );
  }
}

const additiveGateDecision = (changeClass: ChangeClass, env: RuntimeEnv, humanSandbox: boolean): ApplyGateDecision => {
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" && !humanSandbox ? "confirm" : "auto";
  return humanSandbox ? "auto" : "confirm";
};

export function evaluateApplyGateMatrixCore(
  changeClass: ChangeClass,
  env: RuntimeEnv,
  principal: Principal,
  hasAuthorityOrEgressDelta: boolean,
): ApplyGateDecision {
  const humanSandbox = principal === "human" && (env === "dev" || env === "sim");
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (hasAuthorityOrEgressDelta && !humanSandbox) return "confirm";
  return additiveGateDecision(changeClass, env, humanSandbox);
}

export const buildApplyDecisionCore = (input: {
  readonly bundleSha: string;
  readonly changeClass: ChangeClass;
  readonly outcome: ApplyResult["outcome"];
  readonly riskCard: RiskCard;
  readonly pendingId?: string | undefined;
  readonly snapshotId?: string | undefined;
}): ApplyResult => {
  const { bundleSha, changeClass, outcome, riskCard, pendingId, snapshotId } = input;
  return {
    outcome,
    bundle_sha256: bundleSha,
    change_class: changeClass,
    risk_card: riskCard,
    ...optField("pending_id", pendingId),
    ...optField("snapshot_id", snapshotId),
  };
};

export function assertQueuedApplyQuota(pendingForRoot: number, maxPending: number): void {
  if (pendingForRoot >= maxPending) {
    throw createCapcliError({
      code: DiagCode.E_QUEUE_FULL,
      remedy: `pending applies ${pendingForRoot} reached cap ${maxPending}`,
      culprit: "caller",
      measured: pendingForRoot,
      ceiling: maxPending,
    });
  }
}

interface CommitStagedBundleCutoverInput {
  readonly store: EngineStore;
  readonly staged: StagedBundleArtifact;
  readonly expected_base_sha: string | null;
  readonly cell_upgrades: FullCutoverCommitInput["cell_upgrades"];
  readonly signal_upgrades: FullCutoverCommitInput["signal_upgrades"];
  readonly approve_pending_id?: string | undefined;
  readonly artifacts?: Readonly<Record<string, Uint8Array>> | undefined;
  readonly now_ms: number;
  readonly direction?: "forward" | "rollback" | undefined;
  readonly mirror?: MirrorBinding | undefined;
}

const bundleSchemaHashCore = (registry: RegistryJson): string =>
  sha256Hex(
    canonicalizeJcs({
      cells: fromEntries(
        objectEntries(registry.cells).map(([cellId, cell]) => [cellId, { schema_ver: cell.schema_ver, state_schema: cell.state_schema }]),
      ),
      views: fromEntries(objectEntries(registry.views).map(([viewId, view]) => [viewId, view.columns])),
      external_views: fromEntries(
        objectEntries(registry.external_views ?? {}).map(([key, spec]) => [key, { params: spec.params, row: spec.row }]),
      ),
    }),
  );

export async function commitStagedBundleCutover(input: CommitStagedBundleCutoverInput): Promise<CutoverCommitResult> {
  const {
    store,
    staged,
    expected_base_sha,
    cell_upgrades,
    signal_upgrades,
    approve_pending_id,
    artifacts,
    now_ms: nowMs,
    direction,
    mirror,
  } = input;
  return commitCutoverAtomic(
    store,
    {
      bundle: {
        bundle_sha256: staged.bundle_sha256,
        registry_json: canonicalizeJcs(staged.registry),
        contracts_dts: staged.contracts_dts,
        artifacts_zst: compressBundleCells(artifacts ?? staged.cell_js_files),
      },
      expected_base_sha: expected_base_sha,
      cell_upgrades: cell_upgrades,
      signal_upgrades: signal_upgrades,
      cell_indexes: fromEntries(objectEntries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
      cell_schema_vers: fromEntries(objectEntries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver])),
      max_indexes: staged.registry.limits.max_indexes,
      ...optField("approve_pending_id", approve_pending_id),
      now_ms: nowMs,
    },
    { direction: direction ?? "forward", schema_hash: bundleSchemaHashCore(staged.registry) },
    mirror,
  );
}

async function drainLeasedTurns(store: EngineStore, timeoutMs: number, startMs: number): Promise<void> {
  const remaining = Math.max(0, startMs + timeoutMs - nowMs());
  const drained = await waitForCondition(store, () => (readLeasedTurnCount(store) === 0 ? true : null), remaining);
  if (drained !== true) failCore(DiagCode.E_TXN_TIMEOUT, "leased turns active during cutover; retry cutover", "engine");
}

export const insertPendingApply = (store: EngineStore, row: QueuedApplyRow, now_ms: number): QueuedApplyRow =>
  pendingApplies(store).insert(row, now_ms);
export const getPendingApply = (store: EngineStore, pendingId: string): QueuedApplyRow | null => pendingApplies(store).get(pendingId);
export const listPendingApplies = (store: EngineStore, status?: QueuedApplyStatus): readonly QueuedApplyRow[] =>
  pendingApplies(store).list(status);
export const countPendingAppliesForRoot = (store: EngineStore, rootId: string): number => pendingApplies(store).countForRoot(rootId);
export const transitionPendingApply = (store: EngineStore, pendingId: string, to: QueuedApplyStatus, now_ms: number): QueuedApplyRow =>
  pendingApplies(store).transition(pendingId, to, now_ms);
export const refreshPendingApplyBase = (store: EngineStore, pendingId: string, base: string | null, now_ms: number): QueuedApplyRow =>
  pendingApplies(store).refreshBase(pendingId, base, now_ms);

const writePendingApply = async <T>(store: EngineStore, mirror: MirrorBinding | undefined, writeNowMs: number, fn: () => T): Promise<T> => {
  const lease = await assertMirrorFreshForWrite(store, mirror, writeNowMs);
  const result = fn();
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
  readonly now_ms: number;
  readonly mirror?: MirrorBinding | undefined;
}

async function stagePendingApply(input: StagePendingApplyInput): Promise<ApplyResult> {
  const { store, bundle, env, options, changeClass, riskCard, maxPendingApplies, timeoutMs, now_ms: createdAt, mirror } = input;
  const existing = listPendingApplies(store, "pending").find(
    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.root_id && item.env === env,
  );
  const outcome = options.stage ? "staged" : "pending_approval";
  if (existing !== undefined) {
    const refreshed =
      existing.base_bundle_sha === (options.base_bundle_sha ?? null)
        ? existing
        : await writePendingApply(store, mirror, createdAt, () =>
            refreshPendingApplyBase(store, existing.id, options.base_bundle_sha ?? null, createdAt),
          );
    return buildApplyDecisionCore({ bundleSha: bundle.bundle_sha256, changeClass, outcome, riskCard, pendingId: refreshed.id });
  }
  assertQueuedApplyQuota(countPendingAppliesForRoot(store, options.root_id), maxPendingApplies);
  const stageSnap = createBackupSnapshot(store, options.snapshot_dir, createdAt);
  const materialized = materializeStagedBundle(options.bundles_dir, bundle, env);
  if (options.stage) {
    const snapStore = openEngineStore(stageSnap.file_path, { kind: "bootstrap" });
    try {
      await collectPendingUpcasts(snapStore, materialized.bundle_dir, materialized.registry, timeoutMs);
    } finally {
      snapStore.close();
    }
  }
  const pending = await writePendingApply(store, mirror, createdAt, () =>
    insertPendingApply(
      store,
      {
        id: `${bundle.bundle_sha256}_${options.root_id}_${env}`,
        root_id: options.root_id,
        bundle_sha256: bundle.bundle_sha256,
        base_bundle_sha: options.base_bundle_sha ?? null,
        env,
        change_class: changeClass,
        proposed_by: options.proposed_by,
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
    failCore(
      env === "prod" ? DiagCode.E_MISSING_SECRET : DiagCode.E_CONTRACT_VIOLATION,
      `bundle vault_refs ${bundle.vault_refs.join(", ")} require an injected vaultCheck checker; wire vault.check through the supervisor into applyBundleCutover/resolveQueuedApply`,
      "engine",
    );
  await vaultCheck(bundle.vault_refs);
}

function materializeAppliedBundle(options: ApplyOptions, bundle: SignedStagedBundle, env: RuntimeEnv): SignedStagedBundle {
  const materialized = materializeStagedBundle(options.bundles_dir, bundle, env);
  promotePublicSdkContracts(options.bundles_dir, materialized.contracts_dts);
  if (options.worktree_dir !== undefined) writeContractsDts(joinPath(options.worktree_dir, "contracts.d.ts"), materialized.contracts_dts);
  return materialized;
}

export interface ApplySeam {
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
  seam: ApplySeam = {},
): Promise<ApplyResult> {
  const env = assertEnvMatch(store, options.env);
  const verifiedBundle = verifyAndSignBundle(bundle, options, env);
  assertAgentIntent(options.principal, env, options.intent);
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.base_bundle_sha);
  const effectiveLimits = limits ?? prevRegistry?.limits ?? verifiedBundle.registry.limits;
  const changeClass = classifyBundleDiffCore(prevRegistry, verifiedBundle.registry);
  const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, verifiedBundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, verifiedBundle.registry, affectedCells);
  const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
  if (options.stage || (gate === "confirm" && options.approve_pending_id === undefined)) {
    return stagePendingApply({
      store,
      bundle: verifiedBundle,
      env,
      options,
      changeClass,
      riskCard,
      maxPendingApplies: effectiveLimits.max_pending_applies,
      timeoutMs: effectiveLimits.timeout_ms,
      now_ms: startMs,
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
    snapshotId = createBackupSnapshot(store, options.snapshot_dir, startMs).snapshot_id;
    const artifacts = bundleArtifactsWithSig(materialized);
    await commitStagedBundleCutover({
      store,
      staged: materialized,
      expected_base_sha: prevRegistry?.bundle_sha256 ?? null,
      cell_upgrades: cell_upgrades,
      signal_upgrades: signal_upgrades,
      approve_pending_id: options.approve_pending_id,
      artifacts,
      now_ms: startMs,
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
    pendingId: options.approve_pending_id,
    snapshotId,
  });
}

export async function applyBundleCutover(
  store: EngineStore,
  bundle: SignedStagedBundle,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits?: SystemLimits,
  seam: ApplySeam = {},
): Promise<ApplyResult> {
  return applyBundleCutoverAt(store, bundle, prevRegistry, options, limits, nowMs(), seam);
}

type QueuedApplyAction = "approve" | "reject";

interface ResolveQueuedApplyInput extends ApplySeam {
  readonly store: EngineStore;
  readonly pending_id: string;
  readonly action: QueuedApplyAction;
  readonly principal: Principal;
  readonly state_dir: string;
  readonly bundles_dir: string;
  readonly snapshot_dir: string;
  readonly limits?: SystemLimits | undefined;
}

export async function resolveQueuedApply(input: ResolveQueuedApplyInput): Promise<ApplyResult> {
  const {
    store,
    pending_id: pendingId,
    action,
    principal,
    state_dir: stateDir,
    bundles_dir: bundlesDir,
    snapshot_dir: snapshotDir,
    limits,
    direction,
    vaultCheck,
    mirror,
  } = input;
  const startMs = nowMs();
  if (principal !== "human") failCore(DiagCode.E_SCOPE_DENIED, "pending apply resolution requires human principal", "caller");
  const existing = listPendingApplies(store, "pending").find((item) => item.id === pendingId);
  if (existing === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `pending apply ${pendingId} not found`, "caller");
  const env = assertEnvMatch(store, existing.env);
  const prevRegistry = readActiveRegistry(store);
  if (action === "reject") {
    const rejected = await writePendingApply(store, mirror, startMs, () => transitionPendingApply(store, pendingId, "rejected", startMs));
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
      root_id: existing.root_id,
      proposed_by: existing.proposed_by,
      base_bundle_sha: existing.base_bundle_sha,
      approve_pending_id: existing.id,
      state_dir: stateDir,
      bundles_dir: bundlesDir,
      snapshot_dir: snapshotDir,
    },
    limits,
    startMs,
    { direction, vaultCheck, mirror },
  );
}

export async function collectPendingUpcasts(
  store: EngineStore,
  bundleDir: string,
  registry: RegistryJson,
  timeoutMs: number,
): Promise<{ readonly cell_upgrades: readonly CellStateUpgrade[]; readonly signal_upgrades: readonly SignalPayloadUpgrade[] }> {
  const workerOpts = governanceSnapshotWorkerOpts(store);
  const cellRows = readPendingUpcastCells(store).flatMap((row) => {
    const targetCell = registry.cells[row.cellType];
    if (targetCell === undefined || row.schemaVer === targetCell.schema_ver) return [];
    if (row.schemaVer > targetCell.schema_ver) {
      failCore(DiagCode.E_SCHEMA_DRIFT, `cell ${row.cellType} schema_ver ${row.schemaVer} > ${targetCell.schema_ver}`, "caller");
    }
    return [{ row, toVer: targetCell.schema_ver }];
  });
  const signalRows = readPendingUpcastSignals(store).flatMap((sig) => {
    if (sig.payloadRef.startsWith("blob://"))
      failCore(
        DiagCode.E_SCHEMA_DRIFT,
        `signal ${sig.signalId} payload ${sig.payloadRef} requires upcast; blob:// payloads cannot be upcast inline`,
        "caller",
      );
    const parsed = parseSignalTarget(sig.target);
    if (parsed.kind !== "cell") return [];
    const targetCell = registry.cells[parsed.cell_id];
    if (targetCell === undefined || sig.schemaVer === targetCell.schema_ver) return [];
    if (sig.schemaVer > targetCell.schema_ver) {
      failCore(DiagCode.E_SCHEMA_DRIFT, `signal ${sig.target} schema_ver ${sig.schemaVer} > ${targetCell.schema_ver}`, "caller");
    }
    return [{ sig, cellId: parsed.cell_id, msgName: parsed.msg_name, toVer: targetCell.schema_ver }];
  });
  const semaphore = createSemaphore(FROZEN_LIMITS.DEFAULT_WORKERS);
  const cell_upgrades = await Promise.all(
    cellRows.map(({ row, toVer }) =>
      semaphore.run(async (): Promise<CellStateUpgrade> => {
        const res = await runColdUpcastWorker(
          cellWorkerPath(bundleDir, row.cellType),
          { kind: "state", from_ver: row.schemaVer, to_ver: toVer, value: parseJcs(row.jsonState) },
          timeoutMs,
          workerOpts,
        );
        return {
          cell_type: row.cellType,
          scope_key: row.scopeKey,
          partition_key: row.partitionKey,
          expected_epoch: row.stateEpoch,
          to_schema_ver: toVer,
          next_json_state: canonicalizeJcs(res.value),
        };
      }),
    ),
  );
  const signal_upgrades = await Promise.all(
    signalRows.map(({ sig, cellId, msgName, toVer }) =>
      semaphore.run(async (): Promise<SignalPayloadUpgrade> => {
        const res = await runColdUpcastWorker(
          cellWorkerPath(bundleDir, cellId),
          { kind: "signal", from_ver: sig.schemaVer, to_ver: toVer, message: msgName, value: parseJcs(sig.payloadRef) },
          timeoutMs,
          workerOpts,
        );
        return { signal_id: sig.signalId, to_schema_ver: toVer, next_payload_ref: canonicalizeJcs(res.value) };
      }),
    ),
  );
  return { cell_upgrades, signal_upgrades };
}
