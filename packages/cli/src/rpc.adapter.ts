import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { type Socket, connect, createServer } from "node:net";
import { FROZEN_LIMITS, createCapcliError } from "@capcli/contracts";
import type { RpcServerHandle } from "./surface.types";

export function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  if (!existsSync(rawPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect(rawPath);
    socket.setTimeout(500, () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: lineJson,
    signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
  return (await res.text()).trim();
}

export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
  if (endpoint.startsWith("https://") || endpoint.startsWith("http://")) return invokeHttpRpc(endpoint, lineJson);
  const socketPath = endpoint.startsWith("unix://") ? endpoint.slice(7) : endpoint;
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.setTimeout(FROZEN_LIMITS.RPC_TIMEOUT_MS, () => {
      socket.destroy();
      reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    socket.on("data", (chunk: Uint8Array) => {
      total += chunk.byteLength;
      if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
        settled = true;
        socket.destroy();
        reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB"));
        return;
      }
      chunks.push(chunk);
      if (chunk.indexOf(0x0a) !== -1 && !settled) {
        settled = true;
        socket.end();
        resolve(new TextDecoder().decode(concatBytes(chunks)).trim());
      }
    });
    socket.on("error", (err: Error) => reject(createCapcliError("E_IO_UPSTREAM", err.message)));
    socket.on("close", () => {
      if (settled) return;
      const text = new TextDecoder().decode(concatBytes(chunks)).trim();
      if (text.length === 0) {
        reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
        return;
      }
      resolve(text);
    });
    socket.on("connect", () => socket.write(`${lineJson}\n`));
  });
}

function closeServer(server: { close: (done: () => void) => void }): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function drainSocketLines(
  socket: Socket,
  buffer: Uint8Array,
  queue: { current: Promise<void> },
  onLine: (line: string) => Promise<string>,
): Uint8Array {
  let rem = buffer;
  let nl = rem.indexOf(0x0a);
  while (nl !== -1) {
    const line = new TextDecoder().decode(rem.subarray(0, nl));
    rem = rem.subarray(nl + 1);
    void (queue.current = queue.current
      .then(() => onLine(line))
      .then((reply) => {
        if (!socket.destroyed) socket.write(`${reply}\n`);
      })
      .catch(() => {
        if (!socket.destroyed) socket.destroy();
      }));
    nl = rem.indexOf(0x0a);
  }
  return rem;
}

export function startRpcSocketServerAdapter(socketPath: string, onLine: (line: string) => Promise<string>): Promise<RpcServerHandle> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  if (existsSync(rawPath)) unlinkSync(rawPath);
  return new Promise((resolve) => {
    const server = createServer((socket: Socket) => {
      let buffer: Uint8Array = new Uint8Array();
      const queue = { current: Promise.resolve() };
      socket.on("data", (chunk: Uint8Array) => {
        if (buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
          socket.destroy();
          return;
        }
        buffer = drainSocketLines(socket, concatBytes([buffer, chunk]), queue, onLine);
      });
    });
    server.listen(rawPath, () => {
      chmodSync(rawPath, 0o666);
      resolve({ endpoint: rawPath, stop: () => closeServer(server) });
    });
  });
}
