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
  nowMs,
  openEngineStore,
  parseRegistryJson,
  readActiveBundle,
  readInstanceConfig,
  readLeasedTurnCount,
  resolveVaultSecrets,
  setCutoverLocked,
  sleepMs,
  updatePendingApplyStatus,
} from "@capcli/engine";
import {
  type ApplyOptions,
  type ApplyResult,
  type ChangeClass,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  type Principal,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  type StagedBundleArtifact,
  type SystemLimits,
  canonicalizeJcs,
  createCapcliError,
} from "@capcli/protocol";
import { promotePublicSdkContractsAdapter, readBundleSigTextAdapter, writeContractsDtsAdapter } from "./bundle-fs.adapter.js";
import { reproveBundleViewsCore } from "./bundle-seed.core.js";
import { loadStagedBundle, materializeStagedBundle, signStagedBundle, verifyStagedBundleSignature } from "./bundle.wire.js";
import {
  assertBaseBundleCasCore,
  assertPendingApplyQuotaCore,
  buildApplyDecisionCore,
  buildSemanticRiskCardCore,
  classifyBundleDiffCore,
  computeChangedCellIdsCore,
  evaluateApplyGateMatrixCore,
} from "./diff.core.js";
import { collectPendingUpcasts } from "./upcast.wire.js";
export const listPendingApplies = (store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] =>
  listPendingAppliesRows(store, status);
async function drainLeasedTurns(store: EngineStoreHandle, timeoutMs: number): Promise<void> {
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / 50));
  for (let i = 0; i < maxPolls; i += 1) {
    if (readLeasedTurnCount(store) === 0) return;
    await sleepMs(50);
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
  const existing = listPendingAppliesRows(store, "pending").find(
    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.rootId && item.env === env,
  );
  const outcome = options.stageOnly ? "staged" : "pending_approval";
  if (existing !== undefined) return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, outcome, riskCard, existing.id);
  assertPendingApplyQuotaCore(countPendingAppliesForRoot(store, options.rootId), maxPendingApplies);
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
  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, outcome, riskCard, pending.id, stageSnap.snapshotId);
}

function verifyReproveAndSignBundle(bundle: StagedBundleArtifact, options: ApplyOptions): void {
  const sigProp = Object.getOwnPropertyDescriptor(bundle, "bundle_sig_json")?.value;
  const signed = typeof sigProp === "string" || readBundleSigTextAdapter(bundle.bundle_dir) !== null;
  if (signed) verifyStagedBundleSignature(bundle, options.stateDir);
  if (reproveBundleViewsCore(bundle) && signed) {
    throw createCapcliError("E_SCHEMA_DRIFT", "signed bundle view SQL is not in canonical proven form", "engine");
  }
  if (!signed) signStagedBundle(options.stateDir, bundle);
}
const bundleArtifactsWithSig = (bundle: StagedBundleArtifact): Readonly<Record<string, Uint8Array>> => {
  const enc = new TextEncoder();
  const sigText = Object.getOwnPropertyDescriptor(bundle, "bundle_sig_json")?.value;
  const registryText = Object.getOwnPropertyDescriptor(bundle, "bundle_registry_text")?.value;
  const dirFiles = Object.getOwnPropertyDescriptor(bundle, "bundle_dir_files")?.value;
  const dirFile = (name: string): Uint8Array | undefined => {
    const value = typeof dirFiles === "object" && dirFiles !== null ? Object.getOwnPropertyDescriptor(dirFiles, name)?.value : undefined;
    return value instanceof Uint8Array ? value : undefined;
  };
  return {
    ...bundle.cell_js_files,
    "registry.json":
      dirFile("registry.json") ?? enc.encode(typeof registryText === "string" ? registryText : canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": dirFile("contracts.dts") ?? enc.encode(bundle.contracts_dts),
    "vault_refs.json": dirFile("vault_refs.json") ?? enc.encode(canonicalizeJcs(bundle.vault_refs)),
    ...(typeof sigText === "string" ? { "bundle.sig.json": enc.encode(sigText) } : {}),
  };
};

export async function applyBundleCutover(
  store: EngineStoreHandle,
  bundle: StagedBundleArtifact,
  prevRegistry: RegistryJson | null,
  options: ApplyOptions,
  limits?: SystemLimits,
): Promise<ApplyResult> {
  verifyReproveAndSignBundle(bundle, options);
  const env = assertEnvMatch(store, options.env);
  assertAgentIntent(options.principal, env, options.intent);
  assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
  const effectiveLimits = limits ?? prevRegistry?.limits ?? bundle.registry.limits;
  const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
  const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
  const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
  const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
    return stagePendingApply(
      store,
      bundle,
      env,
      options,
      changeClass,
      riskCard,
      effectiveLimits.max_pending_applies,
      effectiveLimits.timeout_ms,
    );
  }
  if (bundle.vault_refs.length > 0)
    resolveVaultSecrets(bundle.vault_refs, options.stateDir, nowMs(), { backend: readInstanceConfig(store).vault.backend });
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
        registry_json: new TextDecoder().decode(bundleArtifactsWithSig(bundle)["registry.json"]),
        contracts_dts: bundle.contracts_dts,
        artifacts_zst: compressBundleCells(bundleArtifactsWithSig(bundle)),
      },
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades,
      signalUpgrades,
      cellIndexes: Object.fromEntries(Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
      cellSchemaVers: Object.fromEntries(
        Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver]),
      ),
      maxIndexes: bundle.registry.limits.max_indexes,
      ...(options.approvePendingId !== undefined ? { approvePendingId: options.approvePendingId } : {}),
      nowMs: lockedAt,
    });
  } finally {
    setCutoverLocked(store, false, nowMs());
  }
  materializeStagedBundle(options.bundlesDir, bundle);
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
  limits?: SystemLimits,
): Promise<ApplyResult> {
  if (principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "pending apply resolution requires human principal");
  const existing = listPendingAppliesRows(store, "pending").find((item) => item.id === pendingId);
  if (existing === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not found`);
  assertEnvMatch(store, existing.env);
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
  if (action === "reject") {
    const rejected = updatePendingApplyStatus(store, pendingId, "rejected");
    return buildApplyDecisionCore(
      rejected.bundle_sha256,
      rejected.change_class,
      "rejected",
      { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 0 },
      rejected.id,
    );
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
