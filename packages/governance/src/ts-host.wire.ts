import type { CellFixtureTurn, CellManifest, Diagnostic } from "@capcli/protocol";
import ts from "typescript";
import {
  checkCellAstPurityCore,
  computeHandlerComplexitiesCore,
  enforceLibCeilingsCore,
  enforceVerifyCeilingsCore,
  inferCellRightsCore,
  runTypecheckFilesCore,
} from "./ast-purity.core";
import { readDirectoryTsFilesAdapter, readTsLibFilesAdapter, resolveTsLibDirAdapter } from "./verify.adapter";
import type { CellAstCheckResult } from "./verify.types";

export function typecheckBundleSources(stagingDir: string, tsLibDir: string): readonly Diagnostic[] {
  const effectiveLib = tsLibDir.length > 0 ? tsLibDir : resolveTsLibDirAdapter();
  return runTypecheckFilesCore(readDirectoryTsFilesAdapter(stagingDir), readTsLibFilesAdapter(effectiveLib), ts.version);
}

export function checkSourceAstPurity(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
  return checkCellAstPurityCore(filePath, sourceText, sliceCell);
}

export function verifyCellAstAndCeilings(
  _filePath: string,
  sourceText: string,
  manifest: CellManifest,
  fixtures: readonly CellFixtureTurn[],
  workerJsByteLength: number,
  maxIndexes: number,
): CellAstCheckResult {
  const complexities = computeHandlerComplexitiesCore(sourceText);
  const inferredRights = inferCellRightsCore(sourceText);
  const ceilingDiags = enforceVerifyCeilingsCore(manifest, fixtures, complexities, workerJsByteLength, maxIndexes);
  return { diagnostics: ceilingDiags, inferredRights };
}

export function verifyLibCeilings(libFileLocs: readonly number[]): readonly Diagnostic[] {
  return enforceLibCeilingsCore(libFileLocs);
}
