import { CapcliDomainError, DiagCode, FROZEN_LIMITS, decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { claimStaleSocketPath, serveIpcSocket, writeStderrJsonLog } from "@capcli/runtime";
import { fail, upstreamLineError } from "./policy.core.js";
import type { LineErrorFormatter, RpcLineHandler, RpcServerHandle } from "./surface.types.js";

export function normalizeRpcSocketPath(socketPath: string): string {
  const raw = socketPath.startsWith("unix://") ? socketPath.slice("unix://".length) : socketPath;
  return /^\/[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
}

export async function startRpcSocketServer(
  socketPath: string,
  onLine: RpcLineHandler,
  formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const rawPath = normalizeRpcSocketPath(socketPath);
  const handle = await serveIpcSocket(
    rawPath,
    async (frame, peerUid) => {
      let line: string;
      try {
        line = decodeUtf8(frame);
      } catch {
        fail(DiagCode.E_CONTRACT_VIOLATION, "invalid UTF-8 rpc frame");
      }
      return utf8Bytes(await onLine(line, peerUid));
    },
    null,
    {
      framing: "line",
      max_frame_bytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      max_in_flight_per_connection: 16,
      max_concurrent: 16,
      idle_timeout_ms: 30_000,
      partial_timeout_ms: 5_000,
      stop_drain_ms: 5_000,
      format_error: ({ error }) =>
        utf8Bytes(
          formatLineError(
            error instanceof CapcliDomainError
              ? { code: error.diagnostic.code, message: error.diagnostic.remedy, retryable: error.diagnostic.retryable ?? false }
              : upstreamLineError(error),
          ),
        ),
    },
  );
  return {
    endpoint: handle.endpoint,
    stop: async () => {
      await handle.stop();
      try {
        await claimStaleSocketPath(rawPath);
      } catch (err) {
        writeStderrJsonLog("rpc_socket_cleanup_failed", { path: rawPath, error: String(err) });
      }
    },
  };
}
