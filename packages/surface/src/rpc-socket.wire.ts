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
  createSocketWriter,
  currentPlatform,
  dirname,
  ensureDir,
  listenSocket,
  lstat,
  nowMs,
  probeUnixSocket,
  sleepMs,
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

/**
 * Native filesystem path for a socket endpoint. Accepts bare paths and
 * unix:// forms, including win32 drive paths (unix://C:\dir\capcli.sock,
 * unix:///C:/dir/capcli.sock), and returns the path handed to the runtime
 * listener unchanged apart from the scheme and the URL slash before a
 * drive letter.
 */
export function normalizeRpcSocketPath(socketPath: string): string {
  const raw = socketPath.startsWith("unix://") ? socketPath.slice("unix://".length) : socketPath;
  return /^\/[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
}

// Bounded retry for transient win32 sharing violations (EBUSY/EPERM while a
// dying daemon or scanner still holds the socket file). A path that stays
// busy fails typed; it is never force-removed.
async function unlinkSocketFile(rawPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      unlinkFile(rawPath);
      return;
    } catch (err) {
      const code = extractErrCode(err instanceof Error ? err : null);
      if (code === "ENOENT") return;
      if ((code !== "EBUSY" && code !== "EPERM") || attempt >= 4)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `cannot remove rpc socket file ${rawPath}${code !== undefined ? ` (${code})` : ""}; stop the process holding it and retry`,
          culprit: "engine",
          retryable: true,
        });
      await sleepMs(50 * (attempt + 1));
    }
  }
}

/**
 * Whether a refused-probe path may be unlinked as stale. A socket file
 * qualifies on every platform. On win32 a stale AF_UNIX file may stat as a
 * regular file instead of a socket, so a regular *.sock file qualifies
 * there too; directories, symlinks, and other files never qualify. The
 * caller probes first and never unlinks a live socket.
 */
export function isStaleSocketCleanupAllowed(
  platform: string,
  rawPath: string,
  stat: { readonly isSocket: boolean; readonly isFile: boolean },
): boolean {
  if (stat.isSocket) return true;
  return platform === "win32" && stat.isFile && /\.sock$/i.test(rawPath);
}

async function assertSocketUnbound(rawPath: string): Promise<void> {
  let stat: ReturnType<typeof lstat>;
  try {
    stat = lstat(rawPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return;
    throw err;
  }
  // Probe before any unlink: a live daemon's socket is never removed.
  // Only a path that refuses connections and qualifies as stale (socket
  // file, or win32 regular *.sock file) is cleaned up.
  if (await probeUnixSocket(rawPath))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `rpc socket already bound by live daemon: ${rawPath}` });
  if (!isStaleSocketCleanupAllowed(currentPlatform(), rawPath, stat))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `refusing non-socket rpc path: ${rawPath}`, culprit: "engine" });
  await unlinkSocketFile(rawPath);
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
  const rawPath = normalizeRpcSocketPath(socketPath);
  const sockDir = dirname(rawPath);
  // Mode is a POSIX request; on win32 the runtime adapter owns what, if
  // anything, it maps to. No 0700 claim is made there.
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
          // Null where the platform has none (win32, HTTP): auth then rests
          // on the permit token alone, exactly as on HTTP. Null never
          // bricks the local daemon and is never replaced by a claimed uid.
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
      // The runtime listener unlinks its own bound file on stop; remove a
      // leftover only if it is still a socket file. A path replaced by a
      // non-socket file during the run is left alone.
      let isSocket = false;
      try {
        isSocket = lstat(rawPath).isSocket;
      } catch (err) {
        if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
      }
      if (isSocket) await unlinkSocketFile(rawPath);
    },
  };
}
