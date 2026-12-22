import { authorizeRight, parseRegistryJson, readActiveBundle } from "@capcli/engine";
import { applyBundleCutover, loadStagedBundle, resolvePendingApply } from "@capcli/governance";
import { type EngineStoreHandle, SHA256_HEX_RE, type StagedBundleArtifact, createCapcliError } from "@capcli/protocol";
import { BUNDLE_ENTRY_RE } from "./archive.core.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { readExportedBundleDirAdapter, readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";
import { fileExistsAdapter, writeTextFileAdapter } from "./fs.adapter.js";
import { renderSkillMdCore } from "./skill.core.js";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types.js";

async function resolvePendingApplyVerb(
  store: EngineStoreHandle,
  opts: VerbCommandOptions,
  principal: "human" | "agent" | "service",
  stateDir: string,
  bundlesDir: string,
  snapshotDir: string,
  workspaceDir: string,
): Promise<VerbResult | undefined> {
  if (opts.approveId !== undefined) {
    const resolved = await resolvePendingApply(store, opts.approveId, "approve", principal, stateDir, bundlesDir, snapshotDir);
    if (resolved.outcome === "applied") {
      const { bundle: activeBundle } = readActiveBundle(store);
      const registry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
      writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(registry));
    }
    return { verb: "apply", stateModified: true, data: { outcome: resolved.outcome }, nextCommand: "capcli status" };
  }
  if (opts.rejectId !== undefined) {
    return {
      verb: "apply",
      stateModified: false,
      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", principal, stateDir, bundlesDir, snapshotDir)).outcome },
      nextCommand: "capcli status",
    };
  }
  return undefined;
}

function resolveApplyTargetBundle(target: string, bundlesDir: string, remoteMode: boolean, stateDir: string): StagedBundleArtifact {
  if (target.length > 0 && !SHA256_HEX_RE.test(target)) {
    if (!remoteMode && fileExistsAdapter(`${target}/registry.json`))
      return readExportedBundleDirAdapter(target, (name) => BUNDLE_ENTRY_RE.test(name), { stateDir });
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha or missing bundle_dir ${target}`);
  }
  const bundleSha = target.length > 0 ? target : readLatestBundleDirAdapter(bundlesDir);
  if (bundleSha === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
  return loadStagedBundle(bundlesDir, bundleSha);
}

export async function runApplyVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  target = "",
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!authorizeRight(auth.rights, "apply")) {
    throw createCapcliError("E_PERMISSION_DENIED", "missing right apply");
  }
  assertPendingApplyFlags(opts, auth.scope_key);
  const bundlesDir = `${ctx.stateDir}/public/bundles`;
  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
  const pending = await resolvePendingApplyVerb(store, opts, auth.principal, ctx.stateDir, bundlesDir, snapshotDir, ctx.workspaceDir);
  if (pending !== undefined) return pending;
  const stagedBundle = resolveApplyTargetBundle(target, bundlesDir, ctx.remoteMode === true, ctx.stateDir);
  const { bundle: activeBundle } = readActiveBundle(store);
  const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  const res = await applyBundleCutover(store, stagedBundle, prevRegistry, {
    env: opts.env,
    principal: auth.principal,
    rootId: auth.root_id,
    proposedBy: auth.id,
    intent: opts.intent,
    baseBundleSha: prevRegistry?.bundle_sha256 ?? null,
    stageOnly: opts.stageOnly === true || opts.dryRun === true,
    stateDir: ctx.stateDir,
    bundlesDir,
    snapshotDir,
    worktreeDir: fileExistsAdapter(worktreeDir) ? worktreeDir : undefined,
  });
  if (res.outcome === "pending_approval") throw buildApprovalRequiredError(res.pending_id);
  if (res.outcome === "applied") {
    writeTextFileAdapter(`${ctx.workspaceDir}/SKILL.md`, renderSkillMdCore(stagedBundle.registry));
  }
  return buildApplyVerbResult(res);
}

function assertPendingApplyFlags(opts: VerbCommandOptions, scopeKey: string): void {
  if ((opts.approveId !== undefined || opts.rejectId !== undefined) && (opts.stageOnly || opts.dryRun))
    throw createCapcliError("E_CONTRACT_VIOLATION", "--approve/--reject cannot combine with --stage/--dry-run");
  if (opts.approveId !== undefined && opts.rejectId !== undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", "cannot supply both --approve and --reject");
  if ((opts.approveId !== undefined || opts.rejectId !== undefined) && scopeKey !== "*")
    throw createCapcliError("E_SCOPE_DENIED", "pending apply approval/rejection requires root scope");
}

function buildApprovalRequiredError(pendingId: string | undefined): Error {
  return createCapcliError(
    "E_APPROVAL_REQUIRED",
    `Human steward must run: capcli apply --approve ${pendingId ?? ""}`,
    "caller",
    1,
    0,
    `capcli apply --approve ${pendingId ?? ""}`,
    undefined,
    pendingId,
  );
}

function buildApplyVerbResult(res: Awaited<ReturnType<typeof applyBundleCutover>>): VerbResult {
  return {
    verb: "apply",
    stateModified: res.outcome === "applied",
    data: {
      outcome: res.outcome,
      bundle_sha256: res.bundle_sha256,
      change_class: res.change_class,
      risk_card: { ...res.risk_card },
      ...(res.pending_id !== undefined ? { pending_id: res.pending_id } : {}),
      ...(res.snapshot_id !== undefined ? { snapshot_id: res.snapshot_id } : {}),
    },
    nextCommand: "capcli status",
  };
}
