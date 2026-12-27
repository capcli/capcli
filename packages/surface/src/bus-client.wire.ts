import type { SqlViewQueryInput } from "@capcli/engine";
import {
  CapcliDomainError,
  DiagCode,
  type VaultRef,
  type ViewEnvelope,
  createCapcliError,
  extractErrCode,
  utf8Bytes,
  viewEnvelopeOfQueryResultCore,
} from "@capcli/protocol";
import { createIpcSocketTransport, join, readOptionalTextFile, writeAtomicBytes } from "@capcli/runtime";
import { type WireClient, type WireTransport, createWireClient } from "@capcli/wire";

export const busSocketPath = (stateDir: string): string => join(stateDir, "private", "bus.sock");
const busTokenPath = (stateDir: string): string => join(stateDir, "private", "bus.token");

export function readBusToken(stateDir: string): string | undefined {
  const raw = readOptionalTextFile(busTokenPath(stateDir))?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export function ipcErrorCode(err: unknown): string | undefined {
  if (err instanceof CapcliDomainError) return err.diagnostic.code;
  return extractErrCode(err);
}

export function writeBusToken(stateDir: string, token: string): void {
  writeAtomicBytes(busTokenPath(stateDir), utf8Bytes(`${token}\n`), { mode: 0o600, dirMode: 0o700 });
}

interface SocketWireTransportInput {
  readonly socketPath: string;
  readonly dataDir: string;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export function createSocketWireTransport(input: SocketWireTransportInput): WireTransport {
  return createIpcSocketTransport({
    kernelSocketPath: input.socketPath,
    chanSocketPath: input.socketPath,
    dataDir: input.dataDir,
    ...(input.token !== undefined ? { token: input.token } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
}

export function createBusClient(input: SocketWireTransportInput): WireClient {
  return createWireClient(createSocketWireTransport(input));
}

export function createBusVaultCheck(stateDir: string): (refs: readonly VaultRef[]) => Promise<void> {
  return async (refs) => {
    try {
      await createKernelBusClient(stateDir, readBusToken(stateDir)).vaultCheck({ vault_refs: refs });
    } catch (err) {
      const code = ipcErrorCode(err);
      if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM && err instanceof CapcliDomainError) throw err;
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `vault.check via the io peer is unavailable: ${err instanceof Error ? err.message : String(err)}; run capcli up`,
        culprit: "engine",
        retryable: true,
      });
    }
  };
}

export function createKernelBusClient(stateDir: string, token?: string): WireClient {
  return createBusClient({
    socketPath: busSocketPath(stateDir),
    dataDir: join(stateDir, "private", "servers", "surface"),
    ...(token !== undefined ? { token } : {}),
  });
}

export async function sqlViewQueryViaBus(stateDir: string, input: SqlViewQueryInput): Promise<ViewEnvelope> {
  let result: Awaited<ReturnType<WireClient["queryRoute"]>>;
  try {
    const { def, ...rest } = input;
    result = await createKernelBusClient(stateDir, readBusToken(stateDir)).queryRoute({
      provider: "sql_view",
      view: def.id,
      def,
      ...rest,
    });
  } catch (err) {
    const code = ipcErrorCode(err);
    if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM && err instanceof CapcliDomainError) throw err;
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `sql_view peer unavailable for view ${input.def.id} under profile isolated: ${err instanceof Error ? err.message : String(err)}; run capcli up`,
      culprit: "engine",
      retryable: true,
    });
  }
  return viewEnvelopeOfQueryResultCore(
    result,
    `sql_view peer returned a view envelope without view_sha256/result_sha256 for view ${input.def.id}; run capcli up`,
  );
}
