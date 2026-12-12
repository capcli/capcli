import type { EngineStoreHandle } from "@capcli/engine";
import { type VerifyReport, verifySystemArchive } from "@capcli/governance";
import { CapcliDomainError, type RegistryJson, createCapcliError, createDiagnostic } from "@capcli/protocol";
import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
  const expected = renderSkillMdCore(report.registry);
  const lineCount = expected.trimEnd().split("\n").length;
  if (lineCount > 30) throw createCapcliError("E_CONTRACT_VIOLATION", `SKILL.md exceeds 30 lines (${lineCount})`, "engine", lineCount, 30);
  const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "");
  return checkSkillDriftCore(onDisk, expected);
}

export async function runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  const archive = collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
  const report = await verifySystemArchive(store, archive, {
    fast: opts.fast,
    contractsOnly: opts.contractsOnly,
    inferRights: opts.inferRights,
    sliceCell: opts.sliceCell,
    noSurface: opts.noSurface,
    worktreeDir: `${ctx.workspaceDir}/.capcli/worktree`,
    bundlesDir: `${ctx.stateDir}/public/bundles`,
  });
  if (!opts.noSurface) verifySurfaceConformance(ctx.workspaceDir, report);
  if (!report.ok) {
    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
    throw new CapcliDomainError("VerifyError", 1, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
  }
  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
    writeBundleExportFiles(opts.bundleOut, report.staged_bundle.cell_js_files);
  }
  return {
    verb: "verify",
    stateModified: false,
    data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
    bundleSha: report.bundle_sha256,
    nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
  };
}
