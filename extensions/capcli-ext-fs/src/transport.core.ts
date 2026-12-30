import { DiagCode, propertyValueCore } from "@capcli/protocol";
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

export function failTransport(message: string): never {
  throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, message);
}

export const decodeOpts = (label: string): { readonly label: string; readonly fail: (message: string) => never } => ({
  label,
  fail: failTransport,
});

export const prefixedDecodeOpts = (
  prefix: string,
): ((label: string) => { readonly label: string; readonly fail: (message: string) => never }) => {
  const fail = (message: string): never => failTransport(`${prefix}: ${message}`);
  return (label: string) => ({ label, fail });
};

const strField = (record: unknown, key: string): string | undefined => {
  const value = propertyValueCore(record, key);
  return typeof value === "string" ? value : undefined;
};

const numField = (record: unknown, key: string): number | undefined => {
  const value = propertyValueCore(record, key);
  return typeof value === "number" ? value : undefined;
};

const strOrStringified = (record: unknown, primary: string, fallback: string): string | undefined => {
  const value = propertyValueCore(record, primary);
  return value !== undefined ? String(value) : strField(record, fallback);
};

function diagnosticError(record: unknown, diagnostic: unknown): FsTransportError | null {
  const code = strField(diagnostic, "code");
  if (code === undefined) return null;
  return new FsTransportError(code, strField(diagnostic, "remedy") ?? code, strField(diagnostic, "remedy"), {
    exitCode: numField(record, "exitCode"),
    expected: strOrStringified(diagnostic, "ceiling", "expected"),
    actual: strOrStringified(diagnostic, "measured", "actual"),
    nextCommand: strField(diagnostic, "next_command"),
  });
}

function codedError(record: unknown, error: unknown): FsTransportError | null {
  const code = strField(record, "code");
  if (code === undefined) return null;
  return new FsTransportError(
    code,
    error instanceof Error ? error.message : code,
    strField(record, "message") ?? strField(record, "remedy"),
    {
      exitCode: numField(record, "exitCode"),
      expected: strField(record, "expected"),
      actual: strField(record, "actual"),
      nextCommand: strField(record, "next_command"),
    },
  );
}

export function asTransportError(error: unknown): FsTransportError {
  if (error instanceof FsTransportError) return error;
  const diagnostic = propertyValueCore(error, "diagnostic");
  if (diagnostic !== undefined) {
    const fromDiagnostic = diagnosticError(error, diagnostic);
    if (fromDiagnostic !== null) return fromDiagnostic;
  }
  const coded = codedError(error, error);
  if (coded !== null) return coded;
  return new FsTransportError(DiagCode.E_IO_UPSTREAM, error instanceof Error ? error.message : String(error));
}
