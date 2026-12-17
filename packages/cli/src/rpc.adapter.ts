import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
import type { RpcServerHandle } from "./surface.types";

export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
  throw new UnimplementedError("rpc.sshTransport");
}

export function startRpcHttpServerAdapter(
  _addr: string,
  _onLine: (line: string, peerUid?: number) => Promise<string>,
): Promise<RpcServerHandle> {
  throw new UnimplementedError("rpc.httpRpc");
}

export function readUnixPeerUidAdapter(_socket: object): number | undefined {
  return undefined;
}

export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  if (!existsSync(rawPath)) return false;
  try {
    const socket = await Bun.connect({
      unix: rawPath,
      socket: {
        data: () => undefined,
        error: () => undefined,
      },
    });
    socket.end();
    return true;
  } catch {
    return false;
  }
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
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(sock) {
          timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              sock.terminate();
              reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
            }
          }, FROZEN_LIMITS.RPC_TIMEOUT_MS);
          sock.write(`${lineJson}\n`);
        },
        data(sock, chunk) {
          total += chunk.byteLength;
          if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            sock.terminate();
            reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB"));
            return;
          }
          chunks.push(new Uint8Array(chunk));
          if (chunk.indexOf(0x0a) !== -1 && !settled) {
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            sock.end();
            resolve(new TextDecoder().decode(concatBytes(chunks)).trim());
          }
        },
        error(_sock, err) {
          if (timer !== undefined) clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(createCapcliError("E_IO_UPSTREAM", err.message));
          }
        },
        close() {
          if (timer !== undefined) clearTimeout(timer);
          if (settled) return;
          settled = true;
          const text = new TextDecoder().decode(concatBytes(chunks)).trim();
          if (text.length === 0) reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
          else resolve(text);
        },
      },
    }).catch((err: unknown) => {
      if (!settled) {
        settled = true;
        reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
      }
    });
  });
}

function drainSocketLines(
  socket: { readonly write: (data: string) => number; readonly terminate: () => void },
  buffer: Uint8Array,
  initialChain: Promise<void>,
  onLine: (line: string) => Promise<string>,
  formatLineError: (msg: string) => string,
): { readonly buffer: Uint8Array; readonly chain: Promise<void> } {
  type ReplyChain = (prev: Promise<void>) => Promise<void>;
  let rem = buffer;
  let nl = rem.indexOf(0x0a);
  const replies: ReplyChain[] = [];
  while (nl !== -1) {
    const line = new TextDecoder().decode(rem.subarray(0, nl));
    rem = rem.subarray(nl + 1);
    replies.push((prev) =>
      prev
        .then(() => onLine(line))
        .then((reply) => {
          socket.write(`${reply}\n`);
        })
        .catch((err: unknown) => {
          socket.write(`${formatLineError(err instanceof Error ? err.message : String(err))}\n`);
        }),
    );
    nl = rem.indexOf(0x0a);
  }
  return { buffer: rem, chain: replies.reduce((acc, next) => next(acc), initialChain) };
}

export async function startRpcSocketServerAdapter(
  socketPath: string,
  onLine: (line: string, peerUid?: number) => Promise<string>,
  formatLineError: (msg: string) => string,
): Promise<RpcServerHandle> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  if (existsSync(rawPath)) unlinkSync(rawPath);
  const stateMap = new WeakMap<object, { buffer: Uint8Array; readonly queue: { current: Promise<void> } }>();
  const listener = Bun.listen({
    unix: rawPath,
    socket: {
      open(sock) {
        stateMap.set(sock, { buffer: new Uint8Array(), queue: { current: Promise.resolve() } });
      },
      data(sock, chunk) {
        const st = stateMap.get(sock);
        if (st === undefined) return;
        if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
          sock.terminate();
          return;
        }
        const peerUid = readUnixPeerUidAdapter(sock);
        const drained = drainSocketLines(
          sock,
          concatBytes([st.buffer, new Uint8Array(chunk)]),
          st.queue.current,
          (line) => onLine(line, peerUid),
          formatLineError,
        );
        stateMap.set(sock, { buffer: drained.buffer, queue: { current: drained.chain } });
      },
      close(sock) {
        stateMap.delete(sock);
      },
    },
  });
  chmodSync(rawPath, 0o666);
  return { endpoint: rawPath, stop: () => Promise.resolve(listener.stop(true)) };
}
