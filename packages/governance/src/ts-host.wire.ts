import type { CellManifest, Diagnostic } from "@capcli/protocol";
import ts from "typescript";
import {
  checkCellAstPurityCore,
  computeHandlerComplexityCore,
  enforceVerifyCeilingsCore,
  inferCellRightsCore,
  runTypecheckProgramCore,
} from "./ast-purity.core";

export function typecheckBundleSources(stagingDir: string, tsLibDir: string): readonly Diagnostic[] {
  return runTypecheckProgramCore(stagingDir, tsLibDir, ts.version);
}

export function verifyCellAstAndCeilings(
  filePath: string,
  sourceText: string,
  manifest: CellManifest,
  libFileLocs: readonly number[],
  workerBundleBytes: number,
  sliceCell?: string,
): readonly Diagnostic[] {
  const astDiags = checkCellAstPurityCore(filePath, sourceText, sliceCell);
  const complexity = computeHandlerComplexityCore(sourceText);
  inferCellRightsCore(sourceText);
  const ceilingDiags = enforceVerifyCeilingsCore(manifest, complexity, libFileLocs, workerBundleBytes);
  return [...astDiags, ...ceilingDiags];
}
