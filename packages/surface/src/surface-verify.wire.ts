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
  type SourceArchive,
  type StagedBundleArtifact,
  TOKEN_CAGE,
  type VerifyReport,
  assertSafeRelativePath,
  createCapcliError,
  createDiagnostic,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
import { projectCaps, summarizeCoverage } from "./caps-projection.core";
import {
  decodeUtf8Adapter,
  encodeBase64Adapter,
  encodeUtf8Adapter,
  fileExistsAdapter,
  readExportedBundleDirAdapter,
  readLatestBundleDirAdapter,
  readOptionalTextFileAdapter,
  writeTextFileAdapter,
} from "./fs.adapter";
import { projectInspectCell } from "./inspect-projection.core";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
import { utf8ByteLenCore } from "./surface-policy.core";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { resolveRequestPermit } from "./views.wire";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd?: string): readonly string[] {
  const expected = renderSkillMdCore(report.registry);
  const lineCount = expected.trimEnd().split("\n").length;
  if (lineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `SKILL.md exceeds ${FROZEN_LIMITS.MAX_SKILL_LINES} lines`,
      "engine",
      lineCount,
      FROZEN_LIMITS.MAX_SKILL_LINES,
    );
  }
  const onDisk = actualSkillMd ?? readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "";
  const drift = [...checkSkillDriftCore(onDisk, expected)];
  for (const flag of BANNED_FLAGS) {
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[\\s\`"'(=])${escaped}(?=$|[\\s\`"'),=])`).test(onDisk)) drift.push(`SKILL.md contains banned flag ${flag}`);
  }
  const summaryBytes = utf8ByteLenCore(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 }));
  if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
  const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
  const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false }, authorizeRight);
  const capCellIds = new Set(caps.cells.map((c) => c.id));
  const capResIds = new Set(caps.resources.map((r) => r.id));
  for (const viewId of Object.keys(report.registry.views)) {
    if (!caps.views.includes(viewId)) drift.push(`status --caps missing view ${viewId}`);
  }
  for (const resId of Object.keys(report.registry.resources)) {
    if (!capResIds.has(resId)) drift.push(`status --caps missing resource ${resId}`);
  }
  for (const [cellId, cell] of Object.entries(report.registry.cells)) {
    if (!capCellIds.has(cellId)) drift.push(`status --caps missing cell ${cellId}`);
    if (cell.doc.trim().length === 0) drift.push(`cell ${cellId} missing .doc()`);
    if (cell.summary !== undefined && (cell.summary.length === 0 || cell.summary.length > FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)) {
      drift.push(`cell ${cellId} .summary() must be 1..${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
    }
    const cov = summarizeCoverage(rootPermit, cellId, cell, authorizeRight);
    const inspected = projectInspectCell(report.registry, cellId, rootPermit.id, cov, undefined, []);
    for (const msg of Object.keys(cell.messages)) {
      if (!inspected.handles.some((h) => h.msg === msg)) drift.push(`inspect ${cellId} missing handle ${msg}`);
    }
    for (const fix of cell.fixtures) {
      if (!Array.isArray(fix.expect_effects)) drift.push(`fixture ${cellId}.${fix.name} missing expect_effects`);
      if (!inspected.fixtures.some((f) => f.name === fix.name)) drift.push(`inspect ${cellId} missing fixture ${fix.name}`);
    }
  }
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
  const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
  const report = await verifySystemArchive(store, archive, {
    fast: opts.fast,
    contractsOnly: opts.contractsOnly,
    inferRights: opts.inferRights,
    sliceCell: opts.sliceCell,
    worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
    bundlesDir: undefined,
  });
  if (!report.ok) {
    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
    throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
  }
  if (!opts.noSurface) {
    const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
    const skillText = remoteArchive !== undefined ? (remoteSkill !== undefined ? decodeUtf8Adapter(remoteSkill.bytes) : "") : undefined;
    const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
    if (drift.length > 0) {
      const first = drift[0] ?? "SKILL.md drift";
      if (first.startsWith("cell ")) throw createCapcliError("E_VERIFY_COMPILE", first, "cell");
      throw createCapcliError("E_VERIFY_SCOPE", first, "caller", drift.length, 0, "capcli init --refresh-surface");
    }
  }
  if (report.staged_bundle !== undefined) {
    materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
  }
  let clientFiles: Record<string, string> | undefined;
  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
    const exportFiles = {
      ...report.staged_bundle.cell_js_files,
      "registry.json": encodeUtf8Adapter(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
      "contracts.d.ts": encodeUtf8Adapter(report.staged_bundle.contracts_dts),
    };
    if (remoteArchive !== undefined) {
      const safeOut = assertSafeRelativePath(opts.bundleOut);
      clientFiles = Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64Adapter(v)]));
    } else {
      writeBundleExportFiles(opts.bundleOut, exportFiles);
    }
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
  if (target.length > 0 && !/^[a-f0-9]{12,64}$/.test(target)) {
    if (!remoteMode && fileExistsAdapter(`${target}/registry.json`)) return readExportedBundleDirAdapter(target);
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
    );
  }
  if (res.outcome === "applied" && fileExistsAdapter(`${ctx.workspaceDir}/SKILL.md`)) {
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
