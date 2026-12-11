import { type Diagnostic, type ExitCode, UnimplementedError } from "@capcli/protocol";

export function formatDiagnosticSpanCore(_diagnostic: Diagnostic, _measureWidth: (text: string) => number): string {
  throw new UnimplementedError("format.diagnosticSpan");
}

export function formatCliFooterCore(_exitCode: ExitCode, _nextCmd: string, _measureWidth: (text: string) => number): string {
  throw new UnimplementedError("format.cliFooter");
}
