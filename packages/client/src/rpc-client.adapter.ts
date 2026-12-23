import { DiagCode, FROZEN_LIMITS, createCapcliError, createUtf8StreamDecoder, utf8Bytes } from "@capcli/protocol";
import { type SocketWriter, afterMs, connectSocket, createSocketWriter } from "@capcli/runtime";

export const RPC_WAIT_TIMEOUT_MS = 15_000;

export function invokeRpcUnixSocket(
  endpoint: string,
  lineJson: string,
  opts?: { readonly timeoutMs?: number; readonly waitDeadline?: boolean },
): Promise<string> {
  const timeoutMs = opts?.timeoutMs ?? FROZEN_LIMITS.RPC_TIMEOUT_MS;
  const socketPath = endpoint.startsWith("unix://") ? endpoint.slice(7) : endpoint;
  return new Promise((resolve, reject) => {
    const decoder = createUtf8StreamDecoder();
    let text = "";
    let total = 0;
    let writer: SocketWriter | undefined;
    let settled = false;
    let opened = false;
    let activeSock: { readonly terminate: () => void } | undefined;
    const ambiguous = (detail: string) =>
      createCapcliError({
        code: DiagCode.E_IO_AMBIGUOUS,
        remedy: `rpc connection to ${endpoint} ${detail} after request was sent; outcome unknown`,
        culprit: "engine",
      });
    const upstreamRetryable = (message: string): Error =>
      createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: message, culprit: "engine", retryable: true });
    const connectTimer = afterMs(FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS, () => {
      if (settled || opened) return;
      settled = true;
      activeSock?.terminate();
      reject(
        upstreamRetryable(
          `rpc endpoint ${endpoint} connect timed out after ${FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS}ms; request not sent; safe to retry`,
        ),
      );
    });
    const timer = afterMs(timeoutMs, () => {
      if (settled) return;
      settled = true;
      activeSock?.terminate();
      if (!opened) {
        reject(upstreamRetryable(`rpc endpoint ${endpoint} timed out before connect; request not sent; safe to retry`));
        return;
      }
      if (opts?.waitDeadline === true) {
        reject(
          createCapcliError({
            code: DiagCode.E_TXN_TIMEOUT,
            remedy: `emit --wait exceeded client deadline ${timeoutMs}ms; signal may still settle; inspect corr before retry`,
            culprit: "engine",
            retryable: true,
          }),
        );
        return;
      }
      reject(ambiguous("timed out"));
    });
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      timer.cancel();
      connectTimer.cancel();
      fn();
    };
    void connectSocket({
      unix: socketPath,
      socket: {
        open(sock) {
          if (settled) {
            sock.terminate();
            return;
          }
          opened = true;
          activeSock = sock;
          writer = createSocketWriter(sock, {
            onWriteError: (err) => settle(() => reject(ambiguous(`failed during write: ${err.message}`))),
          });
          writer.write(utf8Bytes(`${lineJson}\n`));
        },
        drain() {
          writer?.flush();
        },
        data(sock, chunk) {
          total += chunk.byteLength;
          if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
            sock.terminate();
            settle(() => reject(createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: "rpc response exceeds 16MB" })));
            return;
          }
          text += decoder.decode(chunk);
          const nl = text.indexOf("\n");
          if (nl !== -1) {
            sock.end();
            settle(() => resolve(text.slice(0, nl).trim()));
          }
        },
        error(_sock, err) {
          settle(() =>
            reject(
              opened
                ? ambiguous(`errored: ${err.message}`)
                : upstreamRetryable(`rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${err.message}`),
            ),
          );
        },
        close() {
          const body = (text + decoder.decode()).trim();
          settle(() => (body.length === 0 ? reject(ambiguous("closed with empty response")) : resolve(body)));
        },
      },
    }).catch((err: Error) => {
      settle(() =>
        reject(
          opened
            ? ambiguous(`failed: ${err instanceof Error ? err.message : String(err)}`)
            : upstreamRetryable(
                `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${err instanceof Error ? err.message : String(err)}`,
              ),
        ),
      );
    });
  });
}
