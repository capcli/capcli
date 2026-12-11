import { type Diagnostic, type ExitCode, TOKEN_CAGE } from "@capcli/protocol";
import type { VerbResult } from "./surface.types";

export function formatDiagnosticSpanCore(diagnostic: Diagnostic, measureWidth: (text: string) => number): string {
  const parts = [`! ${diagnostic.domain}/${diagnostic.code} culprit=${diagnostic.culprit}`, `remedy=${diagnostic.remedy}`];
  if (diagnostic.span !== undefined) parts.push(`span=${diagnostic.span.file}:${diagnostic.span.line}:${diagnostic.span.col}`);
  if (diagnostic.fix_hint !== undefined) parts.push(`hint=${diagnostic.fix_hint}`);
  if (diagnostic.next_command !== undefined) parts.push(`> next: ${diagnostic.next_command}`);
  const line = parts.join(" ");
  return padToWidth(line, measureWidth);
}

export function formatControlFooterCore(
  exitCode: ExitCode,
  nextCmd: string,
  measureWidth: (text: string) => number,
  diagnostic?: Diagnostic,
): string {
  const codeLabel = exitCode === 0 ? "ok" : `exit=${exitCode}`;
  const footer = `> ${codeLabel} next: ${nextCmd}`;
  if (diagnostic === undefined) return padToWidth(footer, measureWidth);
  const span = formatDiagnosticSpanCore(diagnostic, measureWidth);
  return padToWidth(`${span}\n${footer}`, measureWidth);
}

export function formatControlResultCore(result: VerbResult, measureWidth: (text: string) => number): string {
  const body = JSON.stringify(result.data);
  const footer = formatControlFooterCore(0, result.nextCommand, measureWidth);
  return padToWidth(`${body}\n${footer}`, measureWidth);
}

export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", payloadText: string): void {
  const tokenCount = countTokens(payloadText);
  switch (kind) {
    case "status":
      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, payloadText.length, TOKEN_CAGE.L1_STATUS_BYTES, "status");
      break;
    case "caps":
      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, payloadText.length, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
      break;
    case "leaf":
      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, payloadText.length, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
      break;
    case "json":
      if (payloadText.length > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
        throw new CageViolation(`json envelope ${payloadText.length} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`);
      break;
  }
}

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil) throw new CageViolation(`${kind} payload ${tokens} tokens exceeds ${tokenCeil}`);
  if (bytes > byteCeil) throw new CageViolation(`${kind} payload ${bytes} bytes exceeds ${byteCeil}`);
}

export class CageViolation extends Error {
  public readonly code: string;

  public constructor(message: string) {
    super(message);
    this.code = "E_BUDGET_EXHAUSTED";
  }
}

function countTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

function padToWidth(line: string, measureWidth: (text: string) => number): string {
  return measureWidth(line) > 0 ? line : line;
}
