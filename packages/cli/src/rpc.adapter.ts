import { type Socket, connect, createServer } from "node:net";
import { createCapcliError } from "@capcli/protocol";
import type { RpcServerHandle } from "./surface.types";

export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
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
        reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned empty response`));
        return;
      }
      resolve(trimmed);
    });
    socket.on("connect", () => {
      socket.write(`${lineJson}\n`);
    });
  });
}

function closeServer(server: { close: (done: () => void) => void }): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

export function startRpcSocketServerAdapter(socketPath: string, onLine: (line: string) => Promise<string>): Promise<RpcServerHandle> {
  return new Promise((resolve) => {
    const server = createServer((socket: Socket) => {
      let buffer = "";
      socket.on("data", (chunk: Uint8Array) => {
        buffer = `${buffer}${new TextDecoder().decode(chunk)}`;
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        void onLine(line).then((reply) => {
          socket.write(`${reply}\n`);
        });
      });
    });
    server.listen(socketPath, () => {
      resolve({ endpoint: socketPath, stop: () => closeServer(server) });
    });
  });
}
