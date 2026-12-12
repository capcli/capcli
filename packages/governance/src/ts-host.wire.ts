import type { CellManifest, Diagnostic } from "@capcli/protocol";
import ts from "typescript";
import {
  checkCellAstPurityCore,
  computeHandlerComplexityCore,
  enforceVerifyCeilingsCore,
  inferCellRightsCore,
  runTypecheckProgramCore,
} from "./ast-purity.core";
import { resolveTsLibDirAdapter } from "./verify.adapter";
import type { CellAstCheckResult } from "./verify.types";

export function typecheckBundleSources(stagingDir: string, tsLibDir: string): readonly Diagnostic[] {
  return runTypecheckProgramCore(stagingDir, tsLibDir.length > 0 ? tsLibDir : resolveTsLibDirAdapter(), ts.version);
}

export function verifyCellAstAndCeilings(
  filePath: string,
  sourceText: string,
  manifest: CellManifest,
  libFileLocs: readonly number[],
  workerBundleBytes: number,
  sliceCell?: string,
): CellAstCheckResult {
  const astDiags = checkCellAstPurityCore(filePath, sourceText, sliceCell);
  const complexity = computeHandlerComplexityCore(sourceText);
  const inferredRights = inferCellRightsCore(sourceText);
  const ceilingDiags = enforceVerifyCeilingsCore(manifest, complexity, libFileLocs, workerBundleBytes);
  return { diagnostics: [...astDiags, ...ceilingDiags], inferredRights };
}
