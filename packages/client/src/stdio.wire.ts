import { DiagCode, type RpcErrorPayload, createCapcliError } from "@capcli/protocol";
import { fdIsOpen, readEnvVar, readFdText, stdinIsTty, writeFdText, writeStderrText, writeStdoutText } from "@capcli/runtime";
import type { TransportProgressEvent } from "@dyffr/contracts";

export function readStdinText(): string | null {
  if (stdinIsTty()) return null;
  const text = readFdText(0).trim();
  return text.length > 0 ? text : null;
}

export const writeStderrLine = (line: string): void => {
  writeStderrText(`${line}\n`);
};

export function writePrimaryFrame(text: string): void {
  if (text.length > 0) writeStdoutText(`${text}\n`);
}

export function writeStderrError(payload: RpcErrorPayload): void {
  writeStderrText(`${JSON.stringify(payload)}\n`);
}

export function resolveProgressFd(): number | null {
  const candidate = readEnvVar("DYFFR_PROGRESS_FD");
  if (candidate === undefined || candidate.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(candidate))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `Invalid progress fd "${candidate}"`, culprit: "caller" });
  const fd = Number(candidate);
  if (!Number.isSafeInteger(fd) || fd <= 2)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "Progress fd must be >= 3", culprit: "caller" });
  if (!fdIsOpen(fd))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `Progress fd ${String(fd)} is not an open file descriptor`,
      culprit: "caller",
    });
  return fd;
}

export function writeProgressHeartbeat(
  event: TransportProgressEvent,
  options?: { readonly progressFd?: number | undefined; readonly traceParent?: string | undefined },
): void {
  const line = `${JSON.stringify({ ...event, trace_id: options?.traceParent })}\n`;
  const fd = options?.progressFd;
  if (fd !== undefined && fd > 2) {
    try {
      writeFdText(fd, line);
    } catch {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `Failed to write progress to fd ${String(fd)}`,
        culprit: "caller",
      });
    }
    return;
  }
  writeStderrText(line);
}
