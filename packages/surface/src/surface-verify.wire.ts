import { authorizeRight, parseRegistryJson, readActiveBundle } from "@capcli/engine";
import {
  applyBundleCutover,
  loadStagedBundle,
  materializeStagedBundle,
  resolvePendingApply,
  verifySystemArchive,
} from "@capcli/governance";
import {
  BANNED_FLAGS,
  CapcliDomainError,
  EXIT_CODES,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryJson,
  SHA256_HEX_RE,
  type SourceArchive,
  type StagedBundleArtifact,
  TOKEN_CAGE,
  type VerifyReport,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
} from "@capcli/protocol";
import { decodeUtf8, encodeUtf8 } from "@dyffr/contracts";
import { BUNDLE_ENTRY_RE } from "./archive.core";
import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
import { resolveRequestPermit } from "./auth.wire";
import { projectCaps } from "./caps-projection.core";
import {
  encodeBase64Bytes,
  fileExistsAdapter,
  readExportedBundleDirAdapter,
  readLatestBundleDirAdapter,
  readOptionalTextFileAdapter,
  writeTextFileAdapter,
} from "./fs.adapter";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

const MAX_CONCURRENT_VERIFY = 2;
const verifyCounters = new WeakMap<object, number>();

function acquireVerifySlot(store: object): () => void {
  const cur = verifyCounters.get(store) ?? 0;
  if (cur >= MAX_CONCURRENT_VERIFY) {
    throw createCapcliError("E_IO_RATE_LIMIT", "verify concurrency limit reached; retry shortly", "engine");
  }
  verifyCounters.set(store, cur + 1);
  return () => {
    const now = verifyCounters.get(store) ?? 0;
    if (now > 0) verifyCounters.set(store, now - 1);
  };
}

export function verifySurfaceConformance(
  workspaceDir: string,
  report: VerifyReport,
  actualSkillMd?: string,
  prevRegistry?: RegistryJson | null,
): readonly string[] {
  const baseLineCount = renderSkillMdCore().trimEnd().split("\n").length;
  const expected = renderSkillMdCore(report.registry);
  const activeExpected = prevRegistry !== undefined ? renderSkillMdCore(prevRegistry) : null;
  if (baseLineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `SKILL.md exceeds ${FROZEN_LIMITS.MAX_SKILL_LINES} lines`,
      "engine",
      baseLineCount,
      FROZEN_LIMITS.MAX_SKILL_LINES,
    );
  }
  const onDisk = actualSkillMd ?? readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "";
  const driftCand = checkSkillDriftCore(onDisk, expected);
  const driftActive = activeExpected !== null ? checkSkillDriftCore(onDisk, activeExpected) : driftCand;
  const drift = driftCand.length <= driftActive.length ? [...driftCand] : [...driftActive];
  const isBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);
  const containsBannedFlag = (text: string, flag: string): boolean => {
    for (let from = 0; ; ) {
      const idx = text.indexOf(flag, from);
      if (idx === -1) return false;
      if (isBoundary(text[idx - 1]) && isBoundary(text[idx + flag.length])) return true;
      from = idx + flag.length;
    }
  };

  for (const flag of BANNED_FLAGS) {
    if (containsBannedFlag(onDisk, flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
  }
  const summaryBytes = encodeUtf8(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 })).byteLength;
  if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
  const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
  const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false }, authorizeRight);
  if (encodeUtf8(JSON.stringify(caps)).byteLength > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
    drift.push("status --caps exceeds JSON envelope byte cage");
  return drift;
}

export async function runVerifyVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!authorizeRight(auth.rights, "verify")) {
    throw createCapcliError("E_PERMISSION_DENIED", "missing right verify");
  }
  const release = acquireVerifySlot(store);
  let report: VerifyReport;
  try {
    const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
    report = await verifySystemArchive(store, archive, {
      fast: opts.fast,
      contractsOnly: opts.contractsOnly,
      inferRights: opts.inferRights,
      sliceCell: opts.sliceCell,
      worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
      bundlesDir: undefined,
    });
  } finally {
    release();
  }
  if (!report.ok) {
    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
    throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
  }
  if (!opts.noSurface) {
    const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
    const skillText = remoteArchive !== undefined ? (remoteSkill !== undefined ? decodeUtf8(remoteSkill.bytes) : "") : undefined;
    const { bundle: activeBundle } = readActiveBundle(store);
    const prevReg = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
    const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText, prevReg);
    if (drift.length > 0) {
      const first = drift[0] ?? "SKILL.md drift";
      if (first.startsWith("cell ")) throw createCapcliError("E_VERIFY_COMPILE", first, "cell");
      throw createCapcliError("E_VERIFY_SCOPE", first, "caller", drift.length, 0, "capcli init --refresh-surface");
    }
  }
  if (report.staged_bundle !== undefined) {
    materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
  }
  const exportClientFiles = (bundle: StagedBundleArtifact, bundleOut: string): Record<string, string> | undefined => {
    const exportFiles = {
      ...bundle.cell_js_files,
      "registry.json": encodeUtf8(canonicalizeJcs(bundle.registry)),
      "contracts.d.ts": encodeUtf8(bundle.contracts_dts),
    };
    if (remoteArchive !== undefined) {
      const safeOut = assertSafeRelativePath(bundleOut);
      return Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64Bytes(v)]));
    }
    writeBundleExportFiles(bundleOut, exportFiles);
    return undefined;
  };
  let clientFiles: Record<string, string> | undefined;
  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
    clientFiles = exportClientFiles(report.staged_bundle, opts.bundleOut);
  }
  const presentationVal = {
    bundle_sha256: report.bundle_sha256,
    ok: report.ok,
    stages: report.stages,
    ...(report.inferred_rights !== undefined ? { inferred_rights: report.inferred_rights } : {}),
  };
  return {
    verb: "verify",
    stateModified: false,
    data: {
      ok: report.ok,
      bundle_sha256: report.bundle_sha256,
      stages: report.stages.map((st) => ({ stage: st.stage, ok: st.ok, duration_ms: st.duration_ms })),
      ...(report.inferred_rights !== undefined ? { inferred_rights: report.inferred_rights } : {}),
    },
    presentation: { kind: "verify", value: presentationVal },
    clientFiles,
    nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
  };
}

async function resolvePendingApplyVerb(
  store: EngineStoreHandle,
  opts: VerbCommandOptions,
  principal: "human" | "agent" | "service",
  stateDir: string,
  bundlesDir: string,
  snapshotDir: string,
): Promise<VerbResult | undefined> {
  if (opts.approveId !== undefined) {
    return {
      verb: "apply",
      stateModified: true,
      data: {
        outcome: (await resolvePendingApply(store, opts.approveId, "approve", principal, stateDir, bundlesDir, snapshotDir)).outcome,
      },
      nextCommand: "capcli status",
    };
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

function resolveApplyTargetBundle(target: string, bundlesDir: string, remoteMode: boolean): StagedBundleArtifact {
  if (target.length > 0 && !SHA256_HEX_RE.test(target)) {
    if (!remoteMode && fileExistsAdapter(`${target}/registry.json`))
      return readExportedBundleDirAdapter(target, (name) => BUNDLE_ENTRY_RE.test(name));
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
  if (opts.approveId !== undefined && opts.rejectId !== undefined)
    throw createCapcliError("E_BANNED_FLAG", "cannot supply both --approve and --reject");
  if ((opts.approveId !== undefined || opts.rejectId !== undefined) && auth.scope_key !== "*")
    throw createCapcliError("E_SCOPE_DENIED", "pending apply approval/rejection requires root scope");
  const bundlesDir = `${ctx.stateDir}/public/bundles`;
  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
  const pending = await resolvePendingApplyVerb(store, opts, auth.principal, ctx.stateDir, bundlesDir, snapshotDir);
  if (pending !== undefined) return pending;
  const stagedBundle = resolveApplyTargetBundle(target, bundlesDir, ctx.remoteMode === true);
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
    stageOnly: opts.stageOnly,
    stateDir: ctx.stateDir,
    bundlesDir,
    snapshotDir,
    worktreeDir: fileExistsAdapter(worktreeDir) ? worktreeDir : undefined,
  });
  if (res.outcome === "pending_approval") {
    throw createCapcliError(
      "E_APPROVAL_REQUIRED",
      `Human steward must run: capcli apply --approve ${res.pending_id ?? ""}`,
      "caller",
      1,
      0,
      `capcli apply --approve ${res.pending_id ?? ""}`,
      undefined,
      res.pending_id,
    );
  }
  if (res.outcome === "applied") {
    writeTextFileAdapter(`${ctx.workspaceDir}/SKILL.md`, renderSkillMdCore(stagedBundle.registry));
  }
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
