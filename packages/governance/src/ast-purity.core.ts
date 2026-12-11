import { type Diagnostic, UnimplementedError } from "@capcli/protocol";

export function checkCellAstPurityCore(_filePath: string, _sourceText: string, _sliceCell?: string): readonly Diagnostic[] {
  throw new UnimplementedError("governance.checkAstPurity");
}

export function computeHandlerComplexityCore(_sourceText: string): number {
  throw new UnimplementedError("governance.computeComplexity");
}

export function enforceVerifyCeilingsCore(
  _cellCount: number,
  _libFileLocs: readonly number[],
  _workerBundleBytes: number,
): readonly Diagnostic[] {
  throw new UnimplementedError("governance.enforceCeilings");
}

export function runTypecheckProgramCore(_stagingDir: string, _tsLibDir: string, _tsTargetVersion: string): readonly Diagnostic[] {
  throw new UnimplementedError("governance.runTypecheck");
}
