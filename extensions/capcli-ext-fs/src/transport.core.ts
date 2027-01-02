import { CapcliDomainError, DiagCode } from "@capcli/protocol";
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

export function asFsDiagError(error: unknown): FsDiagError {
  if (error instanceof FsDiagError) return error;
  if (error instanceof CapcliDomainError) {
    const diagnostic = error.diagnostic;
    return new FsDiagError(diagnostic.code, diagnostic.remedy, {
      remedy: diagnostic.remedy,
      exit_code: error.exit_code,
      expected: diagnostic.expected ?? (diagnostic.ceiling === undefined ? undefined : String(diagnostic.ceiling)),
      actual: diagnostic.actual ?? (diagnostic.measured === undefined ? undefined : String(diagnostic.measured)),
      next_command: diagnostic.next_command,
    });
  }
  return new FsDiagError(DiagCode.E_IO_UPSTREAM, error instanceof Error ? error.message : String(error));
}

export function cursorExpiredDiag(error: unknown): FsDiagError {
  const diag = asFsDiagError(error);
  if (diag.code !== DiagCode.E_CURSOR_EXPIRED) throw diag;
  return diag;
}
