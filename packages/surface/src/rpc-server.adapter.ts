import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { FROZEN_LIMITS, UnimplementedError } from "@capcli/protocol";
import type { RpcServerHandle } from "./surface.types";

export function startRpcHttpServerAdapter(
  _addr: string,
  _onLine: (line: string, peerUid?: number) => Promise<string>,
): Promise<RpcServerHandle> {
  throw new UnimplementedError("rpc.httpRpc");
}

function readUnixPeerUidAdapter(_socket: object): number | undefined {
  return undefined;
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
