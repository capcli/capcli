import {
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  concatBytes,
  createCapcliError,
  decodeUtf8,
  extractErrCode,
  utf8Bytes,
} from "@capcli/protocol";
import {
  type RuntimeSocket,
  type SocketWriter,
  type TimerHandle,
  afterMs,
  connectSocket,
  createSocketWriter,
  dirname,
  ensureDir,
  listenSocket,
  lstat,
  nowMs,
  unlinkFile,
} from "@capcli/runtime";
import type { LineErrorFormatter, RpcGate, RpcLineHandler, RpcServerHandle, RpcSocketDeps } from "./surface.types.js";

interface SocketState {
  chunks: Uint8Array[];
  bufferedBytes: number;
  writer: SocketWriter;
  chain: Promise<void>;
  inFlight: number;
  closed: boolean;
  closeAfterDrain: boolean;
  partialSinceMs: number;
  lastActivityMs: number;
  deadlineTimer: TimerHandle | undefined;
  peerUid: number | null;
}

const MAX_CONCURRENT_RPCS = 16;
const MAX_PIPELINED_PER_CONN = 16;
const RPC_PARTIAL_FRAME_TIMEOUT_MS = 5_000;
const RPC_IDLE_TIMEOUT_MS = 30_000;

const writeFramed = (socket: { readonly terminate: () => void }, state: SocketState, text: string): void => {
  const bytes = utf8Bytes(`${text}
`);
  if (!state.writer.write(bytes)) {
    state.closed = true;
    socket.terminate();
  }
};

const failAndClose = (input: {
  readonly socket: { readonly terminate: () => void };
  readonly state: SocketState;
  readonly formatLineError: LineErrorFormatter;
  readonly msg: string;
  readonly code?: string | undefined;
  readonly retryable?: boolean | undefined;
}): void => {
  const { socket, state, formatLineError, msg, code, retryable } = input;
  state.closed = true;
  state.closeAfterDrain = true;
  state.deadlineTimer?.cancel();
  state.writer.markCloseAfterDrain();
  writeFramed(socket, state, formatLineError(msg, code, retryable));
};

const armDeadlineTimer = (socket: { readonly terminate: () => void }, state: SocketState, formatLineError: LineErrorFormatter): void => {
  state.deadlineTimer = afterMs(250, () => {
    if (state.closed) return;
    const now = nowMs();
    if (state.bufferedBytes > 0 && state.partialSinceMs > 0 && now - state.partialSinceMs >= RPC_PARTIAL_FRAME_TIMEOUT_MS) {
      failAndClose({
        socket,
        state,
        formatLineError,
        msg: `rpc frame incomplete: no newline within ${RPC_PARTIAL_FRAME_TIMEOUT_MS}ms`,
        code: DiagCode.E_CONTRACT_VIOLATION,
      });
      return;
    }
    if (state.bufferedBytes === 0 && state.inFlight === 0 && now - state.lastActivityMs >= RPC_IDLE_TIMEOUT_MS) {
      failAndClose({
        socket,
        state,
        formatLineError,
        msg: `rpc connection idle for ${RPC_IDLE_TIMEOUT_MS}ms`,
        code: DiagCode.E_TXN_TIMEOUT,
        retryable: true,
      });
      return;
    }
    armDeadlineTimer(socket, state, formatLineError);
  });
};

async function assertSocketUnbound(rawPath: string): Promise<void> {
  try {
    if (!lstat(rawPath).isSocket)
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `refusing non-socket rpc path: ${rawPath}`, culprit: "engine" });
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return;
    throw err;
  }
  try {
    const sock = await connectSocket({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    sock.end();
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `rpc socket already bound by live daemon: ${rawPath}` });
  } catch (err) {
    const c = extractErrCode(err instanceof Error ? err : null);
    if (c !== "ECONNREFUSED" && c !== "ENOENT") throw err;
  }
  try {
    unlinkFile(rawPath);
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
        return { error: "rpc request exceeds 16MB", code: DiagCode.E_EGRESS_OVERFLOW };
      if (tail.byteLength > 0) {
        state.chunks.push(tail.slice());
        state.bufferedBytes += tail.byteLength;
      }
      return { lines };
    }
    const seg = chunk.subarray(off, nl);
    if (state.bufferedBytes + seg.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES)
      return { error: "rpc request exceeds 16MB", code: DiagCode.E_EGRESS_OVERFLOW };
    const raw = state.chunks.length === 0 ? seg : concatBytes([...state.chunks, seg]);
    state.chunks = [];
    state.bufferedBytes = 0;
    off = nl + 1;
    try {
      lines.push(decodeUtf8(raw));
    } catch {
      return { error: "invalid UTF-8 rpc frame" };
    }
    if (state.inFlight + lines.length > MAX_PIPELINED_PER_CONN)
      return { error: "rpc pipelining limit exceeded", code: DiagCode.E_IO_RATE_LIMIT };
  }
}

function enqueueLines(input: {
  readonly socket: { readonly terminate: () => void };
  readonly state: SocketState;
  readonly lines: readonly string[];
  readonly gate: RpcGate;
  readonly active: Set<Promise<void>>;
  readonly onLine: RpcLineHandler;
  readonly formatLineError: LineErrorFormatter;
}): void {
  const { socket, state, lines, gate, active, onLine, formatLineError } = input;
  for (const line of lines) {
    state.inFlight += 1;
    const next = state.chain.then(async () => {
      const release = gate.tryAcquire();
      let reply: string;
      if (release === null) reply = formatLineError("rpc server saturated", DiagCode.E_IO_RATE_LIMIT, true);
      else {
        try {
          reply = await onLine(line, state.peerUid);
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

export async function startRpcSocketServer(
  socketPath: string,
  onLine: RpcLineHandler,
  formatLineError: LineErrorFormatter,
  deps: RpcSocketDeps,
): Promise<RpcServerHandle> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  const sockDir = dirname(rawPath);
  ensureDir(sockDir, { mode: 0o700 });
  if (lstat(sockDir).isSymbolicLink)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink rpc dir forbidden: ${sockDir}`, culprit: "engine" });
  await assertSocketUnbound(rawPath);
  const stateMap = new WeakMap<RuntimeSocket, SocketState>();
  const active = new Set<Promise<void>>();
  const gate = deps.createGate(MAX_CONCURRENT_RPCS);
  const listener = listenSocket({
    unix: rawPath,
    socket: {
      open(sock) {
        const state: SocketState = {
          chunks: [],
          bufferedBytes: 0,
          writer: createSocketWriter(sock, { maxPendingBytes: FROZEN_LIMITS.MAX_RPC_BYTES }),
          chain: Promise.resolve(),
          inFlight: 0,
          closed: false,
          closeAfterDrain: false,
          partialSinceMs: 0,
          lastActivityMs: nowMs(),
          deadlineTimer: undefined,
          // Kernel peer credential captured at accept; never client-supplied.
          peerUid: sock.peerUid(),
        };
        stateMap.set(sock, state);
        armDeadlineTimer(sock, state, formatLineError);
      },
      data(sock, chunk) {
        const st = stateMap.get(sock);
        if (st === undefined || st.closed) return;
        const extracted = extractLines(st, new Uint8Array(chunk));
        if ("error" in extracted) {
          failAndClose({
            socket: sock,
            state: st,
            formatLineError,
            msg: extracted.error,
            code: extracted.code,
            retryable: extracted.code === DiagCode.E_IO_RATE_LIMIT,
          });
          return;
        }
        st.lastActivityMs = nowMs();
        if (st.bufferedBytes > 0 && st.partialSinceMs === 0) st.partialSinceMs = st.lastActivityMs;
        if (st.bufferedBytes === 0) st.partialSinceMs = 0;
        enqueueLines({ socket: sock, state: st, lines: extracted.lines, gate, active, onLine, formatLineError });
      },
      drain(sock) {
        const st = stateMap.get(sock);
        if (st !== undefined) st.writer.flush();
      },
      error(sock) {
        const st = stateMap.get(sock);
        if (st !== undefined) {
          st.closed = true;
          st.deadlineTimer?.cancel();
        }
      },
      close(sock) {
        const st = stateMap.get(sock);
        if (st !== undefined) {
          st.closed = true;
          st.deadlineTimer?.cancel();
        }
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
        if (lstat(rawPath).isSocket) unlinkFile(rawPath);
      } catch (err) {
        if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
      }
    },
  };
}
