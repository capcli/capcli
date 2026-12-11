import { type Diagnostic, type ExitCode, type JcsObject, type JcsValue, UnimplementedError } from "@capcli/protocol";

export function formatDiagnosticSpanCore(_diagnostic: Diagnostic, _measureWidth: (text: string) => number): string {
  throw new UnimplementedError("format.diagnosticSpan");
}

export function formatCliFooterCore(
  _exitCode: ExitCode,
  _nextCmd: string,
  _measureWidth: (text: string) => number,
  _diagnostic?: Diagnostic,
): string {
  throw new UnimplementedError("format.cliFooter");
}

export function formatStatusReportCore(_data: JcsValue, _measureWidth: (text: string) => number): string {
  throw new UnimplementedError("format.statusReport");
}

export function projectHumanTableRowsCore(_rows: readonly JcsObject[], _columns?: readonly string[]): readonly JcsObject[] {
  throw new UnimplementedError("format.projectHumanTable");
}
