import { CapcliDomainError, extractErrCode, utf8Bytes } from "@capcli/protocol";
import { createIpcSocketTransport, join, readOptionalTextFile, writeAtomicBytes } from "@capcli/runtime";
import { type WireClient, type WireTransport, createWireClient } from "@capcli/wire";

export const busSocketPath = (stateDir: string): string => join(stateDir, "private", "bus.sock");
const busTokenPath = (stateDir: string): string => join(stateDir, "private", "bus.token");
export const serverDataDir = (stateDir: string, serverId: string): string => join(stateDir, "private", "servers", serverId);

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

export function createKernelBusClient(stateDir: string, token?: string): WireClient {
  return createBusClient({
    socketPath: busSocketPath(stateDir),
    dataDir: join(stateDir, "private", "servers", "surface"),
    ...(token !== undefined ? { token } : {}),
  });
}
