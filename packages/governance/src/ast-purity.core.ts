import { type CellFixtureTurn, type CellManifest, type Diagnostic, UnimplementedError } from "@capcli/protocol";

export function checkCellAstPurityCore(_filePath: string, _sourceText: string, _sliceCell?: string): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkAstPurity");
}

export function computeHandlerComplexitiesCore(_sourceText: string): readonly number[] {
  throw new UnimplementedError("governance.computeComplexity");
}

export function inferCellRightsCore(_sourceText: string): readonly string[] {
  throw new UnimplementedError("governance.inferRights");
}

export function enforceVerifyCeilingsCore(
  _manifest: CellManifest,
  _fixtures: readonly CellFixtureTurn[],
  _handlerComplexities: readonly number[],
  _workerBundleBytes: number,
  _maxIndexes: number,
): readonly Diagnostic[] {
  throw new UnimplementedError("governance.enforceCeilings");
}

export function enforceLibCeilingsCore(_libFileLocs: readonly number[]): readonly Diagnostic[] {
  throw new UnimplementedError("governance.enforceLibCeilings");
}

export function runTypecheckFilesCore(
  _stagedFiles: Readonly<Record<string, string>>,
  _tsLibFiles: Readonly<Record<string, string>>,
  _tsTargetVersion: string,
): readonly Diagnostic[] {
  throw new UnimplementedError("governance.runTypecheck");
}
