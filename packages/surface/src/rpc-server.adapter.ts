import { chmodSync, unlinkSync } from "node:fs";
import { FROZEN_LIMITS, UnimplementedError, concatBytes, createCapcliError } from "@capcli/protocol";
import type { RpcServerHandle } from "./surface.types";

interface SocketState {
  buffer: Uint8Array;
  pendingWrite: Uint8Array;
  chain: Promise<void>;
  closed: boolean;
  readonly decoder: TextDecoder;
}

const encoder = new TextEncoder();

function flushPendingWrite(socket: { readonly write: (data: Uint8Array) => number }, state: SocketState): void {
  if (state.pendingWrite.byteLength === 0) return;
  const written = socket.write(state.pendingWrite);
  state.pendingWrite = written >= state.pendingWrite.byteLength ? new Uint8Array() : state.pendingWrite.subarray(written);
}

function writeFramed(socket: { readonly write: (data: Uint8Array) => number }, state: SocketState, text: string): void {
  const bytes = encoder.encode(text);
  state.pendingWrite = state.pendingWrite.byteLength === 0 ? bytes : concatBytes([state.pendingWrite, bytes]);
  flushPendingWrite(socket, state);
}

export function startRpcHttpServerAdapter(
  _addr: string,
  _onLine: (line: string, peerUid?: number) => Promise<string>,
): Promise<RpcServerHandle> {
  throw new UnimplementedError("rpc.httpRpc");
}

function readUnixPeerUidAdapter(_socket: object): number | undefined {
  return undefined;
}

async function assertSocketUnbound(rawPath: string): Promise<void> {
  try {
    const sock = await Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    sock.end();
    throw createCapcliError("E_IO_UPSTREAM", `rpc socket already bound by live daemon: ${rawPath}`);
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
  }
  try {
    unlinkSync(rawPath);
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
  }
}

function drainSocketLines(
  socket: { readonly write: (data: Uint8Array) => number },
  state: SocketState,
  decoder: TextDecoder,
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
    const line = decoder.decode(rem.subarray(0, nl));
    rem = rem.subarray(nl + 1);
    replies.push((prev) =>
      prev.then(async () => {
        let reply: string;
        try {
          reply = await onLine(line);
        } catch (err) {
          reply = formatLineError(err instanceof Error ? err.message : String(err));
        }
        if (!state.closed) writeFramed(socket, state, `${reply}\n`);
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
  await assertSocketUnbound(rawPath);
  const stateMap = new WeakMap<object, SocketState>();
  const listener = Bun.listen({
    unix: rawPath,
    socket: {
      open(sock) {
        stateMap.set(sock, {
          buffer: new Uint8Array(),
          pendingWrite: new Uint8Array(),
          chain: Promise.resolve(),
          closed: false,
          decoder: new TextDecoder(),
        });
      },
      data(sock, chunk) {
        const st = stateMap.get(sock);
        if (st === undefined || st.closed) return;
        if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
          st.closed = true;
          writeFramed(sock, st, `${formatLineError("rpc request exceeds 16MB")}\n`);
          sock.end();
          return;
        }
        const peerUid = readUnixPeerUidAdapter(sock);
        const drained = drainSocketLines(
          sock,
          st,
          st.decoder,
          concatBytes([st.buffer, new Uint8Array(chunk)]),
          st.chain,
          (line) => onLine(line, peerUid),
          formatLineError,
        );
        st.buffer = drained.buffer;
        st.chain = drained.chain;
      },
      drain(sock) {
        const st = stateMap.get(sock);
        if (st !== undefined) flushPendingWrite(sock, st);
      },
      error(sock) {
        const st = stateMap.get(sock);
        if (st !== undefined) st.closed = true;
      },
      close(sock) {
        const st = stateMap.get(sock);
        if (st !== undefined) st.closed = true;
        stateMap.delete(sock);
      },
    },
  });
  chmodSync(rawPath, 0o600);
  return { endpoint: rawPath, stop: () => Promise.resolve(listener.stop(true)) };
}
