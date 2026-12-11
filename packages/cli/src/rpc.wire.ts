import { connect, createServer, type Socket } from "node:net";
import type { EngineStoreHandle } from "@capcli/engine";
import type { JcsValue } from "@capcli/protocol";
import type { RpcFrame, RpcServerHandle } from "./surface.types";

interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

export function resolveRpcEndpoint(cliEnv?: string, envEndpoint?: string, rootEndpoint?: string): string {
  const fromEnv = cliEnv !== undefined ? process.env[cliEnv] : undefined;
  return envEndpoint ?? fromEnv ?? rootEndpoint ?? ".capcli/public/capcli.sock";
}

export function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<RpcRemoteResult> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("error", (err: Error) => {
      reject(err);
    });
    socket.on("close", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        reject(new Error(`rpc endpoint ${endpoint} returned empty response`));
        return;
      }
      resolve(JSON.parse(raw) as RpcRemoteResult);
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
  socket.on("data", (chunk: Buffer) => {
    buffer = `${buffer}${chunk.toString("utf8")}`;
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const frame = JSON.parse(line) as RpcFrame;
    const reply: RpcRemoteResult = { state_modified: false, data: { verb: frame.verb, forwarded: true } };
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
