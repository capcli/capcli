import { type Socket, connect, createServer } from "node:net";
import type { EngineStoreHandle } from "@capcli/engine";
import type { JcsValue } from "@capcli/protocol";
import { assertStrictJcs } from "@capcli/sdk";
import type { RpcFrame, RpcServerHandle } from "./surface.types";

interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

export function resolveRpcEndpoint(cliEnv?: string, envEndpoint?: string, rootEndpoint?: string): string {
  const fromEnv = cliEnv !== undefined ? process.env[cliEnv] : undefined;
  return envEndpoint ?? fromEnv ?? rootEndpoint ?? ".capcli/public/capcli.sock";
}

function decodeRpcResult(raw: string): RpcRemoteResult {
  const parsed = assertStrictJcs(JSON.parse(raw));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { state_modified: false, data: {} };
  const record: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(parsed)) {
    record[key] = value;
  }
  return {
    state_modified: record["state_modified"] === true,
    data: record["data"] ?? {},
  };
}

export function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<RpcRemoteResult> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    let raw = "";
    socket.on("data", (chunk: Uint8Array) => {
      raw = `${raw}${new TextDecoder().decode(chunk)}`;
    });
    socket.on("error", (err: Error) => {
      reject(err);
    });
    socket.on("close", () => {
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        reject(new Error(`rpc endpoint ${endpoint} returned empty response`));
        return;
      }
      resolve(decodeRpcResult(trimmed));
    });
    socket.on("connect", () => {
      const request = { ...frame, permit_token: permitToken };
      socket.write(`${JSON.stringify(request)}\n`);
    });
  });
}

export function startDaemonRpcListener(store: EngineStoreHandle, socketPath: string, _httpsAddr?: string): Promise<RpcServerHandle> {
  return new Promise((resolve) => {
    const server = createServer((socket: Socket) => {
      serveRpcConnection(store, socket);
    });
    server.listen(socketPath, () => {
      resolve({ endpoint: socketPath, stop: () => closeServer(server) });
    });
  });
}

function serveRpcConnection(_store: EngineStoreHandle, socket: Socket): void {
  let buffer = "";
  socket.on("data", (chunk: Uint8Array) => {
    buffer = `${buffer}${new TextDecoder().decode(chunk)}`;
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const reply: RpcRemoteResult = { state_modified: false, data: { forwarded: true } };
    socket.write(`${JSON.stringify(reply)}\n`);
  });
}

function closeServer(server: { close: (done: () => void) => void }): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}
