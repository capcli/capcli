import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { FROZEN_LIMITS, UnimplementedError, assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";

export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
  throw new UnimplementedError("rpc.sshTransport");
}

export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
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
  } catch (err) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ENOENT" || code === "ECONNREFUSED") return false;
    throw createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err));
  }
}

export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array): void {
  const clean = assertSafeRelativePath(rawPath);
  const cwd = process.cwd();
  const target = resolve(cwd, clean);
  const rel = relative(cwd, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd: ${rawPath}`, "caller");
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}

async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: lineJson,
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flushWrite = (sock: { readonly write: (data: Uint8Array) => number }): void => {
      if (pendingWrite.byteLength === 0) return;
      const written = sock.write(pendingWrite);
      pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
    };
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
          pendingWrite = new TextEncoder().encode(`${lineJson}\n`);
          flushWrite(sock);
        },
        drain(sock) {
          flushWrite(sock);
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
          text += decoder.decode(chunk, { stream: true });
          if (chunk.indexOf(0x0a) !== -1 && !settled) {
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            sock.end();
            resolve((text + decoder.decode()).trim());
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
          const body = (text + decoder.decode()).trim();
          if (body.length === 0) reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
          else resolve(body);
        },
      },
    }).catch((err: unknown) => {
      if (timer !== undefined) clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
      }
    });
  });
}
