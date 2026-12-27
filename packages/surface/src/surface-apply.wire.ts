import { matchPermitRightCore, readActiveBundle } from "@capcli/engine";
import { applyBundleCutover, loadStagedBundle, parseRegistryJsonCore, resolveQueuedApply } from "@capcli/governance";
import {
  DiagCode,
  type Principal,
  SHA256_HEX_RE,
  type StagedBundleArtifact,
  type VaultRef,
  assertCombos,
  createCapcliError,
} from "@capcli/protocol";
import { fileExists } from "@capcli/runtime";
import { BUNDLE_ENTRY_RE } from "./archive.core.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { readExportedBundleDir, readLatestBundleSha } from "./bundle.wire.js";
import { createBusVaultCheck } from "./bus-client.wire.js";
import { syncSkillMd } from "./skill.wire.js";
import type { SurfaceStore } from "./store.wire.js";
import type { ApplyCommandOptions, SurfaceContext, VerbResult } from "./surface.types.js";

async function resolvePendingApplyVerb(input: {
  readonly store: SurfaceStore;
  readonly opts: ApplyCommandOptions;
  readonly principal: Principal;
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly snapshotDir: string;
  readonly workspaceDir: string;
  readonly vaultCheck: (refs: readonly VaultRef[]) => Promise<void>;
}): Promise<VerbResult | undefined> {
  const { store, opts, principal, stateDir, bundlesDir, snapshotDir, workspaceDir, vaultCheck } = input;
  if (opts.approveId !== undefined) {
    const resolved = await resolveQueuedApply({
      store,
      pendingId: opts.approveId,
      action: "approve",
      principal,
      stateDir,
      bundlesDir,
      snapshotDir,
      vaultCheck,
    });
    if (resolved.outcome === "applied") {
      const { bundle: activeBundle } = readActiveBundle(store);
      const registry = activeBundle !== null ? parseRegistryJsonCore(activeBundle.registry_json) : null;
      syncSkillMd(workspaceDir, registry);
    }
    return { ok: true, verb: "apply", stateModified: true, data: { outcome: resolved.outcome }, nextCommand: "capcli status" };
  }
  if (opts.rejectId !== undefined) {
    return {
      ok: true,
      verb: "apply",
      stateModified: false,
      data: {
        outcome: (
          await resolveQueuedApply({
            store,
            pendingId: opts.rejectId,
            action: "reject",
            principal,
            stateDir,
            bundlesDir,
            snapshotDir,
            vaultCheck,
          })
        ).outcome,
      },
      nextCommand: "capcli status",
    };
  }
  return undefined;
}

function resolveApplyTargetBundle(target: string, bundlesDir: string, remote: boolean, stateDir: string): StagedBundleArtifact {
  if (target.length > 0 && !SHA256_HEX_RE.test(target)) {
    if (!remote && fileExists(`${target}/registry.json`))
      return readExportedBundleDir(target, (name) => BUNDLE_ENTRY_RE.test(name), { stateDir });
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid bundle sha or missing bundle_dir ${target}` });
  }
  const bundleSha = target.length > 0 ? target : readLatestBundleSha(bundlesDir);
  if (bundleSha === null) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "run capcli verify before capcli apply" });
  return loadStagedBundle(bundlesDir, bundleSha, parseRegistryJsonCore);
}

export async function runApplyVerb(store: SurfaceStore, ctx: SurfaceContext, opts: ApplyCommandOptions, target = ""): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!matchPermitRightCore(auth.rights, "apply")) {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right apply" });
  }
  assertPendingApplyFlags(opts, auth.scope_key);
  const bundlesDir = `${ctx.stateDir}/public/bundles`;
  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
  const vaultCheck = ctx.supervisor?.vaultCheck ?? createBusVaultCheck(ctx.stateDir);
  const pending = await resolvePendingApplyVerb({
    store,
    opts,
    principal: auth.principal,
    stateDir: ctx.stateDir,
    bundlesDir,
    snapshotDir,
    workspaceDir: ctx.workspaceDir,
    vaultCheck,
  });
  if (pending !== undefined) return pending;
  const stagedBundle = resolveApplyTargetBundle(target, bundlesDir, ctx.mode === "remote", ctx.stateDir);
  const { bundle: activeBundle } = readActiveBundle(store);
  const prevRegistry = activeBundle !== null ? parseRegistryJsonCore(activeBundle.registry_json) : null;
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  const res = await applyBundleCutover(
    store,
    stagedBundle,
    prevRegistry,
    {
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
      worktreeDir: fileExists(worktreeDir) ? worktreeDir : undefined,
    },
    undefined,
    { vaultCheck },
  );
  if (res.outcome === "pending_approval") throw buildApprovalRequiredError(res.pending_id);
  if (res.outcome === "applied") {
    syncSkillMd(ctx.workspaceDir, stagedBundle.registry);
  }
  return buildApplyVerbResult(res);
}

function assertPendingApplyFlags(opts: ApplyCommandOptions, scopeKey: string): void {
  assertCombos([
    [
      (opts.approveId !== undefined || opts.rejectId !== undefined) && (opts.stageOnly === true || opts.dryRun === true),
      "--approve/--reject cannot combine with --stage/--dry-run",
    ],
    [opts.approveId !== undefined && opts.rejectId !== undefined, "cannot supply both --approve and --reject"],
  ]);
  if ((opts.approveId !== undefined || opts.rejectId !== undefined) && scopeKey !== "*")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "pending apply approval/rejection requires root scope" });
}

function buildApprovalRequiredError(pendingId: string | undefined): Error {
  return createCapcliError({
    code: DiagCode.E_APPROVAL_REQUIRED,
    remedy: `Human steward must run: capcli apply --approve ${pendingId ?? ""}`,
    culprit: "caller",
    measured: 1,
    ceiling: 0,
    nextCommand: `capcli apply --approve ${pendingId ?? ""}`,
    opId: pendingId,
  });
}

function buildApplyVerbResult(res: Awaited<ReturnType<typeof applyBundleCutover>>): VerbResult {
  return {
    ok: true,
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
