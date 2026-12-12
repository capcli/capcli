import { type Diagnostic, type ExitCode, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
import type { VerbResult } from "./surface.types";

function formatDiagnosticSpanCore(diagnostic: Diagnostic, measureWidth: (text: string) => number): string {
  const parts = [`! ${diagnostic.domain}/${diagnostic.code} culprit=${diagnostic.culprit}`, `remedy=${diagnostic.remedy}`];
  if (diagnostic.span !== undefined) parts.push(`span=${diagnostic.span.file}:${diagnostic.span.line}:${diagnostic.span.col}`);
  if (diagnostic.fix_hint !== undefined) parts.push(`hint=${diagnostic.fix_hint}`);
  if (diagnostic.next_command !== undefined) parts.push(`> next: ${diagnostic.next_command}`);
  const line = parts.join(" ");
  return measureWidth(line) >= 0 ? line : line;
}

function formatControlFooterCore(
  exitCode: ExitCode,
  nextCmd: string,
  measureWidth: (text: string) => number,
  diagnostic?: Diagnostic,
): string {
  const codeLabel = exitCode === 0 ? "ok" : `exit=${exitCode}`;
  const footer = `> ${codeLabel} next: ${nextCmd}`;
  if (diagnostic === undefined) return measureWidth(footer) >= 0 ? footer : footer;
  return `${formatDiagnosticSpanCore(diagnostic, measureWidth)}\n${footer}`;
}

export function formatControlResultCore(result: VerbResult, measureWidth: (text: string) => number): string {
  const body = JSON.stringify(result.data);
  const footer = formatControlFooterCore(0, result.nextCommand, measureWidth);
  return `${body}\n${footer}`;
}

export function formatFailureFooterCore(code: string, remedy: string): string {
  return `! err=${code} remedy=${remedy}`;
}

export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
  const tokenCount = Math.ceil(utf8Bytes / 4);
  switch (kind) {
    case "status":
      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, utf8Bytes, TOKEN_CAGE.L1_STATUS_BYTES, "status");
      break;
    case "caps":
      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, utf8Bytes, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
      break;
    case "leaf":
      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, utf8Bytes, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
      break;
    case "json":
      if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
        throw createCapcliError(
          "E_BUDGET_EXHAUSTED",
          `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
          "engine",
          utf8Bytes,
          TOKEN_CAGE.ENVELOPE_MAX_BYTES,
        );
      break;
  }
}

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
  if (bytes > byteCeil)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
}
