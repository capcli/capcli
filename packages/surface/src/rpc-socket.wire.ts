import {
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  type Semaphore,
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
  awaitListenerReady,
  createSemaphore,
  createSocketWriter,
  currentPlatform,
  ensureDir,
  flushDrainedWriter,
  listenSocket,
  lstat,
  nowMs,
  parentDir,
  probeUnixSocket,
  sleepMs,
  unlinkFile,
} from "@capcli/runtime";
import type { LineErrorFormatter, RpcLineHandler, RpcServerHandle } from "./surface.types.js";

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
  readonly code: string;
  readonly retryable?: boolean | undefined;
}): void => {
  const { socket, state, formatLineError, msg, code, retryable } = input;
  state.closed = true;
  state.closeAfterDrain = true;
  state.deadlineTimer?.cancel();
  state.writer.markCloseAfterDrain();
  writeFramed(socket, state, formatLineError({ code, message: msg, retryable: retryable ?? false }));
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

export function normalizeRpcSocketPath(socketPath: string): string {
  const raw = socketPath.startsWith("unix://") ? socketPath.slice("unix://".length) : socketPath;
  return /^\/[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
}

async function unlinkSocketFile(rawPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      unlinkFile(rawPath);
      return;
    } catch (err) {
      const code = extractErrCode(err);
      if (code === "ENOENT") return;
      if ((code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") || attempt >= 4)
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

export function isStaleSocketCleanupAllowed(
  platform: string,
  rawPath: string,
  stat: { readonly isSocket: boolean; readonly isFile: boolean },
): boolean {
  if (stat.isSocket) return true;
  return platform === "win32" && stat.isFile && /\.sock$/i.test(rawPath);
}

export interface RpcSocketFileDeps {
  readonly platform: string;
  readonly stat: (rawPath: string) => { readonly isSocket: boolean; readonly isFile: boolean };
  readonly probe: (rawPath: string) => Promise<boolean>;
  readonly remove: (rawPath: string) => Promise<void>;
}

function defaultSocketFileDeps(): RpcSocketFileDeps {
  return { platform: currentPlatform(), stat: lstat, probe: probeUnixSocket, remove: unlinkSocketFile };
}

const isAccessDenied = (err: unknown): boolean => {
  const code = extractErrCode(err);
  return code === "EACCES" || code === "EPERM";
};

const isWin32SockPath = (platform: string, rawPath: string): boolean => platform === "win32" && /\.sock$/i.test(rawPath);

async function removeStaleSocketFile(rawPath: string, deps: RpcSocketFileDeps): Promise<void> {
  if (!isWin32SockPath(deps.platform, rawPath)) {
    await deps.remove(rawPath);
    return;
  }
  try {
    await deps.remove(rawPath);
  } catch (err) {
    const code = extractErrCode(err);
    const message = err instanceof Error ? err.message : String(err);
    if (code === "EACCES" || code === "EPERM" || message.includes("(EACCES)") || message.includes("(EPERM)")) return;
    throw err;
  }
}

type SocketStat = { readonly isSocket: boolean; readonly isFile: boolean };

function statSocketFile(rawPath: string, deps: RpcSocketFileDeps): SocketStat | "missing" | "denied" {
  try {
    return deps.stat(rawPath);
  } catch (err) {
    const code = extractErrCode(err);
    if (code === "ENOENT") return "missing";
    if (isAccessDenied(err)) return "denied";
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `cannot inspect rpc socket file ${rawPath}${code !== undefined ? ` (${code})` : ""}; fix its permissions and retry`,
      culprit: "engine",
      retryable: true,
    });
  }
}

async function removeDeniedSocketFile(rawPath: string, deps: RpcSocketFileDeps): Promise<void> {
  if (!isWin32SockPath(deps.platform, rawPath))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `rpc socket held by another process: ${rawPath} (lstat denied access); stop the daemon holding it and retry`,
      culprit: "engine",
      retryable: true,
    });
  await removeStaleSocketFile(rawPath, deps);
}

async function handleMissingOrDenied(stat: SocketStat | "missing" | "denied", rawPath: string, deps: RpcSocketFileDeps): Promise<boolean> {
  if (stat === "missing") return true;
  if (stat !== "denied") return false;
  await removeDeniedSocketFile(rawPath, deps);
  return true;
}

export async function assertRpcSocketUnbound(rawPath: string, deps: RpcSocketFileDeps = defaultSocketFileDeps()): Promise<void> {
  const stat = statSocketFile(rawPath, deps);
  if (stat === "missing") return;
  let live: boolean;
  try {
    live = await deps.probe(rawPath);
  } catch (err) {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `rpc socket held by another process: ${rawPath} (${err instanceof Error ? err.message : String(err)}); stop the daemon holding it and retry`,
      culprit: "engine",
      retryable: true,
    });
  }
  if (live) throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `rpc socket already bound by live daemon: ${rawPath}` });
  if (stat === "denied") {
    await removeDeniedSocketFile(rawPath, deps);
    return;
  }
  if (!isStaleSocketCleanupAllowed(deps.platform, rawPath, stat))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `refusing non-socket rpc path: ${rawPath}`, culprit: "engine" });
  await removeStaleSocketFile(rawPath, deps);
}

export async function cleanupRpcSocketFile(rawPath: string, deps: RpcSocketFileDeps = defaultSocketFileDeps()): Promise<void> {
  const stat = statSocketFile(rawPath, deps);
  if (await handleMissingOrDenied(stat, rawPath, deps)) return;
  if (typeof stat === "object" && isStaleSocketCleanupAllowed(deps.platform, rawPath, stat)) await removeStaleSocketFile(rawPath, deps);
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
  readonly gate: Semaphore;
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
      if (release === null) reply = formatLineError({ code: DiagCode.E_IO_RATE_LIMIT, message: "rpc server saturated", retryable: true });
      else {
        try {
          reply = await onLine(line, state.peerUid);
        } catch (err) {
          reply =
            err instanceof CapcliDomainError
              ? formatLineError({ code: err.diagnostic.code, message: err.diagnostic.remedy, retryable: err.diagnostic.retryable ?? false })
              : formatLineError({
                  code: DiagCode.E_IO_UPSTREAM,
                  message: err instanceof Error ? err.message : String(err),
                  retryable: false,
                });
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

function markSocketClosed(state: SocketState | undefined): void {
  if (state === undefined) return;
  state.closed = true;
  state.deadlineTimer?.cancel();
}

export async function startRpcSocketServer(
  socketPath: string,
  onLine: RpcLineHandler,
  formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const rawPath = normalizeRpcSocketPath(socketPath);
  const sockDir = parentDir(rawPath);
  ensureDir(sockDir, { mode: 0o700 });
  if (lstat(sockDir).isSymbolicLink)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink rpc dir forbidden: ${sockDir}`, culprit: "engine" });
  await assertRpcSocketUnbound(rawPath);
  const stateMap = new WeakMap<RuntimeSocket, SocketState>();
  const active = new Set<Promise<void>>();
  const gate = createSemaphore(MAX_CONCURRENT_RPCS);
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
            code: extracted.code ?? DiagCode.E_CONTRACT_VIOLATION,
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
        flushDrainedWriter(stateMap.get(sock));
      },
      error(sock) {
        markSocketClosed(stateMap.get(sock));
      },
      close(sock) {
        markSocketClosed(stateMap.get(sock));
        stateMap.delete(sock);
      },
    },
  });
  await awaitListenerReady(listener);
  return {
    endpoint: rawPath,
    stop: async () => {
      await listener.stop(false);
      if (active.size > 0) {
        let timer: TimerHandle | undefined;
        const timeout = new Promise<void>((resolveTimeout) => {
          timer = afterMs(5_000, resolveTimeout);
        });
        try {
          await Promise.race([Promise.allSettled([...active]), timeout]);
        } finally {
          timer?.cancel();
        }
      }
      await listener.stop(true);
      await cleanupRpcSocketFile(rawPath);
    },
  };
}
