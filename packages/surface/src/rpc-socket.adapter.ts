import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { CapcliDomainError, FROZEN_LIMITS, concatBytes, createCapcliError, extractErrCode } from "@capcli/protocol";
import type { LineErrorFormatter, RpcGate, RpcServerHandle, RpcSocketDeps } from "./surface.types.js";

type WritableSock = { readonly write: (data: Uint8Array) => number; readonly end: () => void; readonly terminate: () => void };

interface SocketState {
  chunks: Uint8Array[];
  bufferedBytes: number;
  pendingWrite: Uint8Array;
  chain: Promise<void>;
  inFlight: number;
  closed: boolean;
  closeAfterDrain: boolean;
}

const MAX_CONCURRENT_RPCS = 16;
const MAX_PIPELINED_PER_CONN = 16;
const EMPTY = new Uint8Array();
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });

const flushPendingWrite = (socket: WritableSock, state: SocketState): void => {
  if (state.pendingWrite.byteLength === 0) return;
  const written = socket.write(state.pendingWrite);
  state.pendingWrite = written >= state.pendingWrite.byteLength ? EMPTY : state.pendingWrite.subarray(written);
  if (state.pendingWrite.byteLength === 0 && state.closeAfterDrain) socket.end();
};

const writeFramed = (socket: WritableSock, state: SocketState, text: string): void => {
  const bytes = encoder.encode(`${text}\n`);
  if (state.pendingWrite.byteLength + bytes.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
    state.closed = true;
    socket.terminate();
    return;
  }
  state.pendingWrite = state.pendingWrite.byteLength === 0 ? bytes : concatBytes([state.pendingWrite, bytes]);
  flushPendingWrite(socket, state);
};

const failAndClose = (
  socket: WritableSock,
  state: SocketState,
  formatLineError: LineErrorFormatter,
  msg: string,
  code?: string,
  retryable?: boolean,
): void => {
  state.closed = true;
  state.closeAfterDrain = true;
  writeFramed(socket, state, formatLineError(msg, code, retryable));
};

async function assertSocketUnbound(rawPath: string): Promise<void> {
  try {
    if (!lstatSync(rawPath).isSocket()) throw createCapcliError("E_IO_UPSTREAM", `refusing non-socket rpc path: ${rawPath}`, "engine");
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return;
    throw err;
  }
  try {
    const sock = await Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    sock.end();
    throw createCapcliError("E_IO_UPSTREAM", `rpc socket already bound by live daemon: ${rawPath}`);
  } catch (err) {
    const c = extractErrCode(err instanceof Error ? err : null);
    if (c !== "ECONNREFUSED" && c !== "ENOENT") throw err;
  }
  try {
    unlinkSync(rawPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
  }
}

function extractLines(
  state: SocketState,
  chunk: Uint8Array,
): { readonly lines: readonly string[] } | { readonly error: string; readonly code?: string } {
  const lines: string[] = [];
  for (let off = 0; ; ) {
    const nl = chunk.indexOf(0x0a, off);
    if (nl === -1) {
      const tail = chunk.subarray(off);
      if (state.bufferedBytes + tail.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES)
        return { error: "rpc request exceeds 16MB", code: "E_EGRESS_OVERFLOW" };
      if (tail.byteLength > 0) {
        state.chunks.push(tail.slice());
        state.bufferedBytes += tail.byteLength;
      }
      return { lines };
    }
    const seg = chunk.subarray(off, nl);
    if (state.bufferedBytes + seg.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES)
      return { error: "rpc request exceeds 16MB", code: "E_EGRESS_OVERFLOW" };
    const raw = state.chunks.length === 0 ? seg : concatBytes([...state.chunks, seg]);
    state.chunks = [];
    state.bufferedBytes = 0;
    off = nl + 1;
    try {
      lines.push(utf8.decode(raw));
    } catch {
      return { error: "invalid UTF-8 rpc frame" };
    }
    if (state.inFlight + lines.length > MAX_PIPELINED_PER_CONN) return { error: "rpc pipelining limit exceeded", code: "E_IO_RATE_LIMIT" };
  }
}

function enqueueLines(
  socket: WritableSock,
  state: SocketState,
  lines: readonly string[],
  gate: RpcGate,
  active: Set<Promise<void>>,
  onLine: (line: string) => Promise<string>,
  formatLineError: LineErrorFormatter,
): void {
  for (const line of lines) {
    state.inFlight += 1;
    const next = state.chain.then(async () => {
      const release = gate.tryAcquire();
      let reply: string;
      if (release === null) reply = formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true);
      else {
        try {
          reply = await onLine(line);
        } catch (err) {
          reply =
            err instanceof CapcliDomainError
              ? formatLineError(err.diagnostic.remedy, err.diagnostic.code)
              : formatLineError(err instanceof Error ? err.message : String(err));
        } finally {
          release();
        }
      }
      state.inFlight -= 1;
      if (!state.closed) writeFramed(socket, state, reply);
    });
    Object.assign(state, { chain: next });
    active.add(next);
    void next.finally(() => active.delete(next));
  }
}

export async function startRpcSocketServerAdapter(
  socketPath: string,
  onLine: (line: string) => Promise<string>,
  formatLineError: LineErrorFormatter,
  deps: RpcSocketDeps,
): Promise<RpcServerHandle> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  const sockDir = dirname(rawPath);
  mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  if (lstatSync(sockDir).isSymbolicLink())
    throw createCapcliError("E_CONTRACT_VIOLATION", `symlink rpc dir forbidden: ${sockDir}`, "engine");
  await assertSocketUnbound(rawPath);
  const stateMap = new WeakMap<object, SocketState>();
  const active = new Set<Promise<void>>();
  const gate = deps.createGate(MAX_CONCURRENT_RPCS);
  const listener = Bun.listen({
    unix: rawPath,
    socket: {
      open(sock) {
        stateMap.set(sock, {
          chunks: [],
          bufferedBytes: 0,
          pendingWrite: EMPTY,
          chain: Promise.resolve(),
          inFlight: 0,
          closed: false,
          closeAfterDrain: false,
        });
      },
      data(sock, chunk) {
        const st = stateMap.get(sock);
        if (st === undefined || st.closed) return;
        const extracted = extractLines(st, new Uint8Array(chunk));
        if ("error" in extracted) {
          failAndClose(sock, st, formatLineError, extracted.error, extracted.code, extracted.code === "E_IO_RATE_LIMIT");
          return;
        }
        enqueueLines(sock, st, extracted.lines, gate, active, onLine, formatLineError);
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
  return {
    endpoint: rawPath,
    stop: async () => {
      await listener.stop(false);
      await deps.drainActive(active);
      await listener.stop(true);
      try {
        if (lstatSync(rawPath).isSocket()) unlinkSync(rawPath);
      } catch (err) {
        if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
      }
    },
  };
}
