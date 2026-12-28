import { DiagCode } from "@capcli/protocol";
import type { FsTransportErrorOptions } from "./transport.types.js";

export class FsTransportError extends Error {
  readonly code: string;
  readonly remedy: string | undefined;
  readonly exitCode: number | undefined;
  readonly expected: string | undefined;
  readonly actual: string | undefined;
  readonly nextCommand: string | undefined;

  constructor(code: string, message: string, remedy?: string, options: FsTransportErrorOptions = {}) {
    super(message);
    this.name = "FsTransportError";
    this.code = code;
    this.remedy = remedy;
    this.exitCode = options.exitCode;
    this.expected = options.expected;
    this.actual = options.actual;
    this.nextCommand = options.nextCommand;
  }
}

export const transportError = (code: string, message: string, remedy?: string): FsTransportError =>
  new FsTransportError(code, message, remedy);

const isRecordLike = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const strField = (record: Record<string, unknown>, key: string): string | undefined =>
  typeof record[key] === "string" ? record[key] : undefined;

const numField = (record: Record<string, unknown>, key: string): number | undefined =>
  typeof record[key] === "number" ? record[key] : undefined;

const strOrStringified = (record: Record<string, unknown>, primary: string, fallback: string): string | undefined =>
  record[primary] !== undefined ? String(record[primary]) : strField(record, fallback);

function diagnosticError(record: Record<string, unknown>, diagnostic: Record<string, unknown>): FsTransportError | null {
  const code = strField(diagnostic, "code");
  if (code === undefined) return null;
  return new FsTransportError(code, strField(diagnostic, "remedy") ?? code, strField(diagnostic, "remedy"), {
    exitCode: numField(record, "exitCode"),
    expected: strOrStringified(diagnostic, "ceiling", "expected"),
    actual: strOrStringified(diagnostic, "measured", "actual"),
    nextCommand: strField(diagnostic, "next_command") ?? strField(diagnostic, "nextCommand"),
  });
}

function codedError(record: Record<string, unknown>, error: unknown): FsTransportError | null {
  const code = strField(record, "code");
  if (code === undefined) return null;
  return new FsTransportError(code, error instanceof Error ? error.message : code, strField(record, "hint") ?? strField(record, "remedy"), {
    exitCode: numField(record, "exitCode") ?? numField(record, "exit_code"),
    expected: strField(record, "expected"),
    actual: strField(record, "actual"),
    nextCommand: strField(record, "next_command") ?? strField(record, "nextCommand"),
  });
}

export function asTransportError(error: unknown): FsTransportError {
  if (error instanceof FsTransportError) return error;
  if (isRecordLike(error)) {
    const diagnostic = error["diagnostic"];
    if (isRecordLike(diagnostic)) {
      const fromDiagnostic = diagnosticError(error, diagnostic);
      if (fromDiagnostic !== null) return fromDiagnostic;
    }
    const coded = codedError(error, error);
    if (coded !== null) return coded;
  }
  return new FsTransportError(DiagCode.E_IO_UPSTREAM, error instanceof Error ? error.message : String(error));
}
