import { CapcliDomainError, DiagCode, type IpcErrorPayload, type JcsValue, createCapcliError } from "@capcli/protocol";
import type { VaultScanResult } from "./driver.types.js";

export const errMessageCore = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const UPSTREAM_DIAGNOSTIC = { code: DiagCode.E_IO_UPSTREAM, culprit: "engine", retryable: true } as const;

export const upstreamErrorCore = (remedy: string): Error => createCapcliError({ ...UPSTREAM_DIAGNOSTIC, remedy });

export const secretLeakErrorCore = (result: VaultScanResult): Error =>
  createCapcliError({
    code: DiagCode.E_SECRET_LEAK,
    remedy: `vault secret detected in payload (confidence=${result.confidence ?? "high"} kind=${result.kind ?? "raw"})`,
    culprit: "cell",
  });

export type IpcErrorPayloadCore = IpcErrorPayload & Record<string, JcsValue>;

export const ipcErrorPayloadCore = (err: unknown): IpcErrorPayloadCore => ({
  code: err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM,
  message: errMessageCore(err),
  retryable: err instanceof CapcliDomainError ? err.diagnostic.retryable === true : true,
});

export const domainOrWrapCore = (err: unknown, fallback: Error): Error => (err instanceof CapcliDomainError ? err : fallback);
