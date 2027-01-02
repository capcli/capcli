import { DiagCode, propertyValueCore } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import { FsDiagError } from "./errno.core.js";

export type RpcVerb = "bundle.schema" | "log.snapshot" | "log.tail" | "query" | "emit";

export interface RpcInvoker {
  invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown>;
}

export function failDiag(message: string): never {
  throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, message);
}

export function reqIntRange(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) failDiag(`${name} must be an integer ${min}..${max}`);
  return value;
}

export const decodeOpts = (label: string): { readonly label: string; readonly fail: (message: string) => never } => ({
  label,
  fail: failDiag,
});

export const prefixedDecodeOpts = (
  prefix: string,
): ((label: string) => { readonly label: string; readonly fail: (message: string) => never }) => {
  const fail = (message: string): never => failDiag(`${prefix}: ${message}`);
  return (label: string) => ({ label, fail });
};

const stringProp = (record: unknown, key: string): string | undefined => {
  const value = propertyValueCore(record, key);
  return typeof value === "string" ? value : undefined;
};

const numberProp = (record: unknown, key: string): number | undefined => {
  const value = propertyValueCore(record, key);
  return typeof value === "number" ? value : undefined;
};

const stringifiedProp = (record: unknown, primary: string, fallback: string): string | undefined => {
  const value = propertyValueCore(record, primary);
  return value !== undefined ? String(value) : stringProp(record, fallback);
};

function diagnosticError(record: unknown, diagnostic: unknown): FsDiagError | null {
  const code = stringProp(diagnostic, "code");
  if (code === undefined) return null;
  const remedy = stringProp(diagnostic, "remedy");
  return new FsDiagError(code, remedy ?? code, {
    remedy,
    exitCode: numberProp(record, "exit_code") ?? numberProp(diagnostic, "exit_code"),
    expected: stringifiedProp(diagnostic, "ceiling", "expected"),
    actual: stringifiedProp(diagnostic, "measured", "actual"),
    nextCommand: stringProp(diagnostic, "next_command"),
  });
}

function codedError(record: unknown, error: unknown): FsDiagError | null {
  const code = stringProp(record, "code");
  if (code === undefined) return null;
  return new FsDiagError(code, error instanceof Error ? error.message : code, {
    remedy: stringProp(record, "message") ?? stringProp(record, "remedy"),
    exitCode: numberProp(record, "exit_code"),
    expected: stringProp(record, "expected"),
    actual: stringProp(record, "actual"),
    nextCommand: stringProp(record, "next_command"),
  });
}

export function asFsDiagError(error: unknown): FsDiagError {
  if (error instanceof FsDiagError) return error;
  const diagnostic = propertyValueCore(error, "diagnostic");
  if (diagnostic !== undefined) {
    const fromDiagnostic = diagnosticError(error, diagnostic);
    if (fromDiagnostic !== null) return fromDiagnostic;
  }
  const coded = codedError(error, error);
  if (coded !== null) return coded;
  return new FsDiagError(DiagCode.E_IO_UPSTREAM, error instanceof Error ? error.message : String(error));
}

export function cursorExpiredDiag(error: unknown): FsDiagError {
  const diag = asFsDiagError(error);
  if (diag.code !== DiagCode.E_CURSOR_EXPIRED) throw diag;
  return diag;
}
