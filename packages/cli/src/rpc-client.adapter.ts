import { existsSync } from "node:fs";
import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";

export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
  throw new UnimplementedError("rpc.sshTransport");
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
    const decoder = new TextDecoder();
    let text = "";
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
      if (!settled) {
        settled = true;
        reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
      }
    });
  });
}
