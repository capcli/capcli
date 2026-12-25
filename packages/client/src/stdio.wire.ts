import type { TransportErrorPayload } from "@capcli/protocol";
import { fdIsOpen, readEnvVar, readFdText, stdinIsTty, writeFdText, writeStderrText, writeStdoutText } from "@capcli/runtime";
import { CliFlagError } from "./cli-parse.core.js";
import type { TransportProgressEvent } from "./transport.types.js";

interface CliChannelOptions {
  readonly progressFd?: number | undefined;
  readonly traceParent?: string | undefined;
}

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

export function writeStderrError(payload: TransportErrorPayload): void {
  writeStderrText(`${JSON.stringify(payload)}\n`);
}

export function resolveProgressFd(rawFd?: number): number | null {
  const candidate = rawFd !== undefined ? String(rawFd) : readEnvVar("DYFFR_PROGRESS_FD");
  if (candidate === undefined || candidate.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(candidate)) {
    throw new CliFlagError("INVALID_FLAG", `Invalid progress fd "${candidate}"`);
  }
  const fd = Number(candidate);
  if (!Number.isSafeInteger(fd) || fd <= 2) throw new CliFlagError("INVALID_FLAG", "Progress fd must be >= 3");
  if (!fdIsOpen(fd)) throw new CliFlagError("INVALID_FLAG", `Progress fd ${String(fd)} is not an open file descriptor`);
  return fd;
}

export function writeProgressHeartbeat(event: TransportProgressEvent, options?: CliChannelOptions): void {
  const line = `${JSON.stringify({ ...event, trace_id: options?.traceParent })}\n`;
  const fd = options?.progressFd;
  if (fd !== undefined && fd > 2) {
    try {
      writeFdText(fd, line);
    } catch {
      throw new CliFlagError("INVALID_FLAG", `Failed to write progress to fd ${String(fd)}`);
    }
    return;
  }
  writeStderrText(line);
}
