import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { FROZEN_LIMITS, concatBytes, createCapcliError } from "@capcli/protocol";
import type { RpcServerHandle } from "./surface.types";

type LineErrorFormatter = (msg: string, code?: string, retryable?: boolean) => string;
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
const SHUTDOWN_DRAIN_MS = 5_000;
const EMPTY = new Uint8Array();
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });
const errCode = (err: unknown): string | undefined =>
  err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;

const createRpcGate = (max: number) => {
  let active = 0;
  return {
    tryAcquire: (): (() => void) | null => {
      if (active >= max) return null;
      active += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          active -= 1;
        }
      };
    },
  };
};

const drainActive = async (active: ReadonlySet<Promise<void>>): Promise<void> => {
  if (active.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...active]),
      new Promise<void>((res) => {
        timer = setTimeout(res, SHUTDOWN_DRAIN_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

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

const parseHttpBind = (addr: string): { readonly hostname: string; readonly port: number; readonly path: string } => {
  const url = new URL(addr.includes("://") ? addr : addr.startsWith(":") ? `http://127.0.0.1${addr}` : `http://${addr}`);
  if (url.protocol !== "http:")
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported rpc protocol ${url.protocol}; terminate TLS externally`, "caller");
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid rpc port in ${addr}`, "caller");
  const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  return { hostname, port, path: url.pathname || "/" };
};

const readBoundedBody = async (req: Request, maxBytes: number): Promise<string> => {
  const cl = Number(req.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > maxBytes) throw new RangeError("rpc request exceeds 16MB");
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  for (let total = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return utf8.decode(concatBytes(chunks));
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new RangeError("rpc request exceeds 16MB");
    }
    chunks.push(value);
  }
};

const jsonResp = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "application/json" } });

export function startRpcHttpServerAdapter(
  addr: string,
  onLine: (line: string, peerUid?: number) => Promise<string>,
  formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const { hostname, port, path } = parseHttpBind(addr);
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const active = new Set<Promise<void>>();
  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: FROZEN_LIMITS.MAX_RPC_BYTES,
    idleTimeout: 30,
    fetch: async (req): Promise<Response> => {
      if (new URL(req.url).pathname !== path) return jsonResp(formatLineError("unknown rpc path"), 404);
      if (req.method !== "POST") return jsonResp(formatLineError("rpc requires POST"), 405);
      if (req.headers.has("origin")) return jsonResp(formatLineError("browser origin rejected"), 403);
      if (req.headers.get("content-type")?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
        return jsonResp(formatLineError("rpc requires application/json"), 415);
      }
      const release = gate.tryAcquire();
      if (release === null) return jsonResp(formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true), 503);
      let done!: () => void;
      const task = new Promise<void>((res) => {
        done = res;
      });
      active.add(task);
      try {
        const body = await readBoundedBody(req, FROZEN_LIMITS.MAX_RPC_BYTES);
        return jsonResp(await onLine(body));
      } catch (err) {
        if (err instanceof RangeError) return jsonResp(formatLineError(err.message, "E_EGRESS_OVERFLOW"), 413);
        if (err instanceof TypeError) return jsonResp(formatLineError("invalid UTF-8 rpc body"), 400);
        return jsonResp(formatLineError(err instanceof Error ? err.message : String(err)), 200);
      } finally {
        release();
        active.delete(task);
        done();
      }
    },
  });
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return Promise.resolve({
    endpoint: `http://${hostFmt}:${server.port}${path}`,
    stop: async () => {
      server.stop(false);
      await drainActive(active);
      server.stop(true);
    },
  });
}

// Bun.listen does not expose Unix socket fd/SO_PEERCRED; unix auth relies on 0o600 socket ACL + bearer token.
function readUnixPeerUidAdapter(_socket: object): number | undefined {
  return undefined;
}

async function assertSocketUnbound(rawPath: string): Promise<void> {
  try {
    if (!lstatSync(rawPath).isSocket()) throw createCapcliError("E_IO_UPSTREAM", `refusing non-socket rpc path: ${rawPath}`, "engine");
  } catch (err) {
    if (errCode(err) === "ENOENT") return;
    throw err;
  }
  try {
    const sock = await Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    sock.end();
    throw createCapcliError("E_IO_UPSTREAM", `rpc socket already bound by live daemon: ${rawPath}`);
  } catch (err) {
    const c = errCode(err);
    if (c !== "ECONNREFUSED" && c !== "ENOENT") throw err;
  }
  try {
    unlinkSync(rawPath);
  } catch (err) {
    if (errCode(err) !== "ENOENT") throw err;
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
  gate: ReturnType<typeof createRpcGate>,
  active: Set<Promise<void>>,
  onLine: (line: string) => Promise<string>,
  formatLineError: LineErrorFormatter,
): void {
  for (const line of lines) {
    state.inFlight += 1;
    const next = state.chain.then(async () => {
      const release = gate.tryAcquire();
      let reply: string;
      if (release === null) {
        reply = formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true);
      } else {
        try {
          reply = await onLine(line);
        } catch (err) {
          reply = formatLineError(err instanceof Error ? err.message : String(err));
        } finally {
          release();
        }
      }
      state.inFlight -= 1;
      if (!state.closed) writeFramed(socket, state, reply);
    });
    state.chain = next;
    active.add(next);
    void next.finally(() => active.delete(next));
  }
}

export async function startRpcSocketServerAdapter(
  socketPath: string,
  onLine: (line: string, peerUid?: number) => Promise<string>,
  formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  const sockDir = dirname(rawPath);
  mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  if (lstatSync(sockDir).isSymbolicLink())
    throw createCapcliError("E_CONTRACT_VIOLATION", `symlink rpc dir forbidden: ${sockDir}`, "engine");
  await assertSocketUnbound(rawPath);
  const stateMap = new WeakMap<object, SocketState>();
  const active = new Set<Promise<void>>();
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const prevUmask = process.umask(0o177);
  let listener: ReturnType<typeof Bun.listen>;
  try {
    listener = Bun.listen({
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
          const peerUid = readUnixPeerUidAdapter(sock);
          enqueueLines(sock, st, extracted.lines, gate, active, (line) => onLine(line, peerUid), formatLineError);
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
  } finally {
    process.umask(prevUmask);
  }
  return {
    endpoint: rawPath,
    stop: async () => {
      listener.stop(false);
      await drainActive(active);
      listener.stop(true);
      try {
        if (lstatSync(rawPath).isSocket()) unlinkSync(rawPath);
      } catch {
        /* already gone */
      }
    },
  };
}
