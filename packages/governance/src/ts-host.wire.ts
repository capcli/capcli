import type { CellManifest, Diagnostic } from "@capcli/contracts";
import ts from "typescript";
import {
  checkCellAstPurityCore,
  computeHandlerComplexitiesCore,
  enforceLibCeilingsCore,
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
  workerBundleBytes: number,
  maxIndexes: number,
  sliceCell?: string,
): CellAstCheckResult {
  const astDiags = checkCellAstPurityCore(filePath, sourceText, sliceCell);
  const complexities = computeHandlerComplexitiesCore(sourceText);
  const inferredRights = inferCellRightsCore(sourceText);
  const ceilingDiags = enforceVerifyCeilingsCore(manifest, complexities, workerBundleBytes, maxIndexes);
  return { diagnostics: [...astDiags, ...ceilingDiags], inferredRights };
}

export function verifyLibCeilings(libFileLocs: readonly number[]): readonly Diagnostic[] {
  return enforceLibCeilingsCore(libFileLocs);
}
