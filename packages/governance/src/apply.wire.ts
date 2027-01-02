import {
  type CutoverCommitResult,
  type EngineStore,
  type MirrorBinding,
  type SignedStagedBundle,
  assertAgentIntentCore,
  assertEnvMatch,
  assertMirrorFreshForWrite,
  cellWorkerPath,
  commitCutoverAtomic,
  compressBundleCells,
  countAffectedCells,
  createBackupSnapshot,
  governanceSnapshotWorkerOpts,
  loadStagedBundle,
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
  materializeStagedBundle,
  promotePublicSdkContracts,
  verifyAndSignBundle,
  writeContractsDts,
} from "./bundle.wire.js";
import { buildSemanticRiskCardCore, classifyBundleDiffCore, computeChangedCellIdsCore } from "./diff.core.js";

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
  readonly bundle_sha: string;
  readonly change_class: ChangeClass;
  readonly outcome: ApplyResult["outcome"];
  readonly risk_card: RiskCard;
  readonly pending_id?: string | undefined;
  readonly snapshot_id?: string | undefined;
}): ApplyResult => ({
  outcome: input.outcome,
  bundle_sha256: input.bundle_sha,
  change_class: input.change_class,
  risk_card: input.risk_card,
  ...optField("pending_id", input.pending_id),
  ...optField("snapshot_id", input.snapshot_id),
});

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
  readonly change_class: ChangeClass;
  readonly risk_card: RiskCard;
  readonly max_pending_applies: number;
  readonly timeout_ms: number;
  readonly now_ms: number;
  readonly mirror?: MirrorBinding | undefined;
}

async function stagePendingApply(input: StagePendingApplyInput): Promise<ApplyResult> {
  const { store, bundle, env, options, change_class, risk_card, max_pending_applies, timeout_ms, now_ms: createdAt, mirror } = input;
  const existing = pendingApplies(store)
    .list("pending")
    .find((item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.root_id && item.env === env);
  const outcome = options.stage ? "staged" : "pending_approval";
  if (existing !== undefined) {
    const refreshed =
      existing.base_bundle_sha === (options.base_bundle_sha ?? null)
        ? existing
        : await writePendingApply(store, mirror, createdAt, () =>
            pendingApplies(store).refresh_base(existing.id, options.base_bundle_sha ?? null, createdAt),
          );
    return buildApplyDecisionCore({ bundle_sha: bundle.bundle_sha256, change_class, outcome, risk_card, pending_id: refreshed.id });
  }
  assertQueuedApplyQuota(pendingApplies(store).count_for_root(options.root_id), max_pending_applies);
  const stageSnap = createBackupSnapshot(store, options.snapshot_dir, createdAt);
  const materialized = materializeStagedBundle(options.bundles_dir, bundle, env);
  if (options.stage) {
    const snap_store = openEngineStore(stageSnap.file_path, { kind: "bootstrap" });
    try {
      await collectPendingUpcasts(snap_store, materialized.bundle_dir, materialized.registry, timeout_ms);
    } finally {
      snap_store.close();
    }
  }
  const pending = await writePendingApply(store, mirror, createdAt, () =>
    pendingApplies(store).insert(
      {
        id: `${bundle.bundle_sha256}_${options.root_id}_${env}`,
        root_id: options.root_id,
        bundle_sha256: bundle.bundle_sha256,
        base_bundle_sha: options.base_bundle_sha ?? null,
        env,
        change_class,
        proposed_by: options.proposed_by,
        created_at: createdAt,
        status: "pending",
      },
      createdAt,
    ),
  );
  return buildApplyDecisionCore({
    bundle_sha: bundle.bundle_sha256,
    change_class,
    outcome,
    risk_card,
    pending_id: pending.id,
    snapshot_id: stageSnap.snapshot_id,
  });
}

type VaultCheckFn = (refs: readonly VaultRef[]) => Promise<void>;

export async function assertBundleVaultSecretsResolvable(
  bundle: SignedStagedBundle,
  vault_check?: VaultCheckFn | undefined,
  env?: RuntimeEnv | undefined,
): Promise<void> {
  if (bundle.vault_refs.length === 0) return;
  if (vault_check === undefined)
    failCore(
      env === "prod" ? DiagCode.E_MISSING_SECRET : DiagCode.E_CONTRACT_VIOLATION,
      `bundle vault_refs ${bundle.vault_refs.join(", ")} require an explicit vault_check input; wire vault.check through the supervisor into applyBundleCutover/resolveQueuedApply`,
      "engine",
    );
  await vault_check(bundle.vault_refs);
}

function materializeAppliedBundle(options: ApplyOptions, bundle: SignedStagedBundle, env: RuntimeEnv): SignedStagedBundle {
  const materialized = materializeStagedBundle(options.bundles_dir, bundle, env);
  promotePublicSdkContracts(options.bundles_dir, materialized.contracts_dts);
  if (options.worktree_dir !== undefined) writeContractsDts(joinPath(options.worktree_dir, "contracts.d.ts"), materialized.contracts_dts);
  return materialized;
}

export interface ApplyCutoverInput {
  readonly direction?: "forward" | "rollback" | undefined;
  readonly vault_check?: VaultCheckFn | undefined;
  readonly mirror?: MirrorBinding | undefined;
  readonly now_ms?: number | undefined;
}

export async function applyBundleCutover(
  store: EngineStore,
  bundle: SignedStagedBundle,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits?: SystemLimits,
  input: ApplyCutoverInput = {},
): Promise<ApplyResult> {
  const startMs = input.now_ms ?? nowMs();
  const env = assertEnvMatch(store, options.env);
  const verifiedBundle = verifyAndSignBundle(bundle, options, env);
  assertAgentIntentCore(options.principal, env, options.intent);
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
      change_class: changeClass,
      risk_card: riskCard,
      max_pending_applies: effectiveLimits.max_pending_applies,
      timeout_ms: effectiveLimits.timeout_ms,
      now_ms: startMs,
      mirror: input.mirror,
    });
  }
  await assertBundleVaultSecretsResolvable(verifiedBundle, input.vault_check, env);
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
      direction: input.direction,
      mirror: input.mirror,
    });
  } finally {
    setCutoverLocked(store, false, nowMs());
  }
  return buildApplyDecisionCore({
    bundle_sha: verifiedBundle.bundle_sha256,
    change_class: changeClass,
    outcome: "applied",
    risk_card: riskCard,
    pending_id: options.approve_pending_id,
    snapshot_id: snapshotId,
  });
}

type QueuedApplyAction = "approve" | "reject";

interface ResolveQueuedApplyInput extends ApplyCutoverInput {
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
    vault_check,
    mirror,
  } = input;
  const startMs = nowMs();
  if (principal !== "human") failCore(DiagCode.E_SCOPE_DENIED, "pending apply resolution requires human principal", "caller");
  const existing = pendingApplies(store)
    .list("pending")
    .find((item) => item.id === pendingId);
  if (existing === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `pending apply ${pendingId} not found`, "caller");
  const env = assertEnvMatch(store, existing.env);
  const prevRegistry = readActiveRegistry(store);
  if (action === "reject") {
    const rejected = await writePendingApply(store, mirror, startMs, () =>
      pendingApplies(store).transition(pendingId, "rejected", startMs),
    );
    return buildApplyDecisionCore({
      bundle_sha: rejected.bundle_sha256,
      change_class: rejected.change_class,
      outcome: "rejected",
      risk_card: { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 0 },
      pending_id: rejected.id,
    });
  }
  const staged = loadStagedBundle(bundlesDir, existing.bundle_sha256, env);
  return applyBundleCutover(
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
    { direction, vault_check, mirror, now_ms: startMs },
  );
}

export async function collectPendingUpcasts(
  store: EngineStore,
  bundle_dir: string,
  registry: RegistryJson,
  timeoutMs: number,
): Promise<{ readonly cell_upgrades: readonly CellStateUpgrade[]; readonly signal_upgrades: readonly SignalPayloadUpgrade[] }> {
  const workerOpts = governanceSnapshotWorkerOpts(store);
  const cellRows = readPendingUpcastCells(store).flatMap((row) => {
    const targetCell = registry.cells[row.cell_type];
    if (targetCell === undefined || row.schema_ver === targetCell.schema_ver) return [];
    if (row.schema_ver > targetCell.schema_ver) {
      failCore(DiagCode.E_SCHEMA_DRIFT, `cell ${row.cell_type} schema_ver ${row.schema_ver} > ${targetCell.schema_ver}`, "caller");
    }
    return [{ row, toVer: targetCell.schema_ver }];
  });
  const signalRows = readPendingUpcastSignals(store).flatMap((sig) => {
    if (sig.payload_ref.startsWith("blob://"))
      failCore(
        DiagCode.E_SCHEMA_DRIFT,
        `signal ${sig.signal_id} payload ${sig.payload_ref} requires upcast; blob:// payloads cannot be upcast inline`,
        "caller",
      );
    const parsed = parseSignalTarget(sig.target);
    if (parsed.kind !== "cell") return [];
    const targetCell = registry.cells[parsed.cell_id];
    if (targetCell === undefined || sig.schema_ver === targetCell.schema_ver) return [];
    if (sig.schema_ver > targetCell.schema_ver) {
      failCore(DiagCode.E_SCHEMA_DRIFT, `signal ${sig.target} schema_ver ${sig.schema_ver} > ${targetCell.schema_ver}`, "caller");
    }
    return [{ sig, cellId: parsed.cell_id, msgName: parsed.msg_name, toVer: targetCell.schema_ver }];
  });
  const semaphore = createSemaphore(FROZEN_LIMITS.DEFAULT_WORKERS);
  const cell_upgrades = await Promise.all(
    cellRows.map(({ row, toVer }) =>
      semaphore.run(async (): Promise<CellStateUpgrade> => {
        const res = await runColdUpcastWorker(
          cellWorkerPath(bundle_dir, row.cell_type),
          { kind: "state", from_ver: row.schema_ver, to_ver: toVer, value: parseJcs(row.json_state) },
          timeoutMs,
          workerOpts,
        );
        return {
          cell_type: row.cell_type,
          scope_key: row.scope_key,
          partition_key: row.partition_key,
          expected_epoch: row.state_epoch,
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
          cellWorkerPath(bundle_dir, cellId),
          { kind: "signal", from_ver: sig.schema_ver, to_ver: toVer, message: msgName, value: parseJcs(sig.payload_ref) },
          timeoutMs,
          workerOpts,
        );
        return { signal_id: sig.signal_id, to_schema_ver: toVer, next_payload_ref: canonicalizeJcs(res.value) };
      }),
    ),
  );
  return { cell_upgrades, signal_upgrades };
}
