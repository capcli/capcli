import type { Diagnostic } from "@capcli/protocol";
import ts from "typescript";
import {
  checkCellAstPurityCore,
  computeHandlerComplexityCore,
  enforceVerifyCeilingsCore,
  runTypecheckProgramCore,
} from "./ast-purity.core";

export function typecheckBundleSources(stagingDir: string, tsLibDir: string): readonly Diagnostic[] {
  return runTypecheckProgramCore(stagingDir, tsLibDir, ts.version);
}

export function verifyCellAstAndCeilings(
  filePath: string,
  sourceText: string,
  libFileLocs: readonly number[],
  workerBundleBytes: number,
  sliceCell?: string,
): readonly Diagnostic[] {
  const astDiags = checkCellAstPurityCore(filePath, sourceText, sliceCell);
  const complexity = computeHandlerComplexityCore(sourceText);
  const ceilingDiags = enforceVerifyCeilingsCore(complexity, libFileLocs, workerBundleBytes);
  return [...astDiags, ...ceilingDiags];
}
