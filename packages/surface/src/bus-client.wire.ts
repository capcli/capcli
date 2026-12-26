import { CapcliDomainError, extractErrCode, utf8Bytes } from "@capcli/protocol";
import { createIpcSocketTransport, join, readOptionalTextFile, writeAtomicBytes } from "@capcli/runtime";
import { type WireClient, type WireTransport, createWireClient } from "@capcli/wire";

/**
 * Surface IPC paths + client composition. The socket/file/timer transport
 * itself is single-owned by `@capcli/runtime` (createIpcSocketTransport).
 * Path conventions (all inside the owner-only private tree):
 * - kernel bus socket: `<state>/private/bus.sock`, token `<state>/private/bus.token`
 * - per-server channel: `<state>/private/servers/<id>/chan.sock`
 * - per-server data: `<state>/private/servers/<id>/` (cursor.json, quarantine.ndjson)
 */

export const busSocketPath = (stateDir: string): string => join(stateDir, "private", "bus.sock");
const busTokenPath = (stateDir: string): string => join(stateDir, "private", "bus.token");
export const serverDataDir = (stateDir: string, serverId: string): string => join(stateDir, "private", "servers", serverId);

export function readBusToken(stateDir: string): string | undefined {
  const raw = readOptionalTextFile(busTokenPath(stateDir))?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

/** Diagnostic code of an IPC failure (domain error or wire RPC error). */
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

/** Wire transport over one IPC socket (kernel bus or a server channel). */
export function createSocketWireTransport(input: SocketWireTransportInput): WireTransport {
  return createIpcSocketTransport({
    kernelSocketPath: input.socketPath,
    chanSocketPath: input.socketPath,
    dataDir: input.dataDir,
    ...(input.token !== undefined ? { token: input.token } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
}

/** Wire client bound to one IPC socket (kernel bus or a server channel). */
export function createBusClient(input: SocketWireTransportInput): WireClient {
  return createWireClient(createSocketWireTransport(input));
}

/** Bus client for the kernel bus socket under `<state>/private/bus.sock`. */
export function createKernelBusClient(stateDir: string, token?: string): WireClient {
  return createBusClient({
    socketPath: busSocketPath(stateDir),
    dataDir: join(stateDir, "private", "servers", "surface"),
    ...(token !== undefined ? { token } : {}),
  });
}
