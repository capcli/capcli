import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { FROZEN_LIMITS, assertSafeRelativePath, concatBytes, createCapcliError, extractErrCode } from "@capcli/protocol";
import { writeAtomicBytesAdapter } from "./stdio.adapter";

const PROBE_TIMEOUT_MS = Math.min(FROZEN_LIMITS.RPC_TIMEOUT_MS, FROZEN_LIMITS.MIRROR_HEARTBEAT_MS);
const errCodeOf = (err: Error | undefined | null): string | undefined => extractErrCode(err);
const escapesBase = (base: string, target: string, allowEqual: boolean): boolean => {
  const rel = relative(base, target);
  return (!allowEqual && rel === "") || rel.startsWith("..") || isAbsolute(rel);
};

export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connect = Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    const socket = await Promise.race([
      connect,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          void connect.then(
            (s) => s.terminate(),
            () => undefined,
          );
          rej(createCapcliError("E_IO_UPSTREAM", `rpc probe timed out: ${rawPath}`));
        }, PROBE_TIMEOUT_MS);
      }),
    ]);
    socket.end();
    return true;
  } catch (err) {
    const code = errCodeOf(err instanceof Error ? err : undefined);
    if (code === "ENOENT" || code === "ECONNREFUSED") return false;
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array): void {
  const clean = assertSafeRelativePath(rawPath);
  const realCwd = realpathSync(process.cwd());
  const target = resolve(realCwd, clean);
  if (escapesBase(realCwd, target, false)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd: ${rawPath}`, "caller");
  }
  for (let probe = target; ; ) {
    try {
      if (escapesBase(realCwd, realpathSync(probe), true)) {
        throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd via symlink: ${rawPath}`, "caller");
      }
      break;
    } catch (err) {
      if (errCodeOf(err instanceof Error ? err : undefined) !== "ENOENT") throw err;
      try {
        lstatSync(probe);
        throw createCapcliError("E_CONTRACT_VIOLATION", `dangling symlink at output path: ${rawPath}`, "caller");
      } catch (linkErr) {
        if (errCodeOf(linkErr instanceof Error ? linkErr : undefined) !== "ENOENT") throw linkErr;
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  writeAtomicBytesAdapter(target, bytes);
}

async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: lineJson,
    redirect: "error",
    signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
  const declaredLen = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > FROZEN_LIMITS.MAX_RPC_BYTES) {
    throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
  }
  if (res.body === null) return (await res.text()).trim();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
      await reader.cancel();
      throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(concatBytes(chunks)).trim();
}

export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
  if (endpoint.startsWith("https://") || endpoint.startsWith("http://")) return invokeHttpRpc(endpoint, lineJson);
  const socketPath = endpoint.startsWith("unix://") ? endpoint.slice(7) : endpoint;
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let text = "";
    let total = 0;
    let pendingWrite = new Uint8Array();
    let settled = false;
    let activeSock: { readonly terminate: () => void } | undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      activeSock?.terminate();
      reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
    }, FROZEN_LIMITS.RPC_TIMEOUT_MS);
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const flushWrite = (sock: { readonly write: (data: Uint8Array) => number }): void => {
      if (pendingWrite.byteLength === 0) return;
      try {
        const written = sock.write(pendingWrite);
        pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
      } catch (err) {
        settle(() => reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err))));
      }
    };
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(sock) {
          if (settled) {
            sock.terminate();
            return;
          }
          activeSock = sock;
          pendingWrite = new TextEncoder().encode(`${lineJson}\n`);
          flushWrite(sock);
        },
        drain(sock) {
          flushWrite(sock);
        },
        data(sock, chunk) {
          total += chunk.byteLength;
          if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
            sock.terminate();
            settle(() => reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB")));
            return;
          }
          text += decoder.decode(chunk, { stream: true });
          const nl = text.indexOf("\n");
          if (nl !== -1) {
            sock.end();
            settle(() => resolve(text.slice(0, nl).trim()));
          }
        },
        error(_sock, err) {
          settle(() => reject(createCapcliError("E_IO_UPSTREAM", err.message)));
        },
        close() {
          const body = (text + decoder.decode()).trim();
          settle(() =>
            body.length === 0
              ? reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`))
              : resolve(body),
          );
        },
      },
    }).catch((err) => {
      settle(() => reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err))));
    });
  });
}
