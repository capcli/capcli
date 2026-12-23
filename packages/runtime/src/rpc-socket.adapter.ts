import { isIP } from "node:net";
import { DiagCode, FROZEN_LIMITS, createCapcliError, extractErrCode } from "@capcli/protocol";
import { type TimerHandle, afterMs } from "./runtime.adapter.js";

export const ipAddressFamily: typeof isIP = isIP;

export interface RuntimeSocket {
  readonly write: (bytes: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
}

export interface RuntimeSocketHandlers {
  readonly open?: ((socket: RuntimeSocket) => void) | undefined;
  readonly data?: ((socket: RuntimeSocket, chunk: Uint8Array) => void) | undefined;
  readonly drain?: ((socket: RuntimeSocket) => void) | undefined;
  readonly error?: ((socket: RuntimeSocket, error: Error) => void) | undefined;
  readonly close?: ((socket: RuntimeSocket) => void) | undefined;
}

export type RuntimeConnectOptions =
  | { readonly unix: string; readonly socket: RuntimeSocketHandlers }
  | { readonly hostname: string; readonly port: number; readonly socket: RuntimeSocketHandlers };

export interface RuntimeListener {
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

function definedHandlers(handlers: RuntimeSocketHandlers) {
  return {
    ...(handlers.open !== undefined ? { open: handlers.open } : {}),
    ...(handlers.data !== undefined ? { data: handlers.data } : {}),
    ...(handlers.drain !== undefined ? { drain: handlers.drain } : {}),
    ...(handlers.error !== undefined ? { error: handlers.error } : {}),
    ...(handlers.close !== undefined ? { close: handlers.close } : {}),
  };
}

export function connectSocket(options: RuntimeConnectOptions): Promise<RuntimeSocket> {
  const socket = definedHandlers(options.socket);
  if ("unix" in options) return Bun.connect({ unix: options.unix, socket });
  return Bun.connect({ hostname: options.hostname, port: options.port, socket });
}

export function listenSocket(options: { readonly unix: string; readonly socket: RuntimeSocketHandlers }): RuntimeListener {
  const listener = Bun.listen({ unix: options.unix, socket: definedHandlers(options.socket) });
  return {
    stop: async (closeActiveConnections?: boolean): Promise<void> => {
      await listener.stop(closeActiveConnections);
    },
  };
}

const PROBE_TIMEOUT_MS = Math.min(FROZEN_LIMITS.RPC_TIMEOUT_MS, FROZEN_LIMITS.MIRROR_HEARTBEAT_MS);

export async function probeUnixSocket(socketPath: string): Promise<boolean> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  let timer: TimerHandle | undefined;
  try {
    const connect = connectSocket({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    const socket = await Promise.race([
      connect,
      new Promise<never>((_, rej) => {
        timer = afterMs(PROBE_TIMEOUT_MS, () => {
          void connect.then(
            (s) => s.terminate(),
            () => undefined,
          );
          rej(
            createCapcliError({
              code: DiagCode.E_IO_UPSTREAM,
              remedy: `rpc probe timed out: ${rawPath}; safe to retry`,
              culprit: "engine",
              retryable: true,
            }),
          );
        });
      }),
    ]);
    socket.end();
    return true;
  } catch (err) {
    const code = extractErrCode(err instanceof Error ? err : undefined);
    if (code === "ENOENT" || code === "ECONNREFUSED") return false;
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err instanceof Error ? err.message : String(err) });
  } finally {
    timer?.cancel();
  }
}
