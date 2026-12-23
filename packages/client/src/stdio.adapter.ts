import { createUtf8StreamDecoder } from "@capcli/protocol";
import type { ExitCode } from "@capcli/protocol";
import { fstatSync, readFileSync, writeSync } from "@capcli/runtime";
import type { TransportErrorPayload, TransportProgressEvent } from "@dyffr/contracts";
import { type CliChannelOptions, CliFlagError } from "./transport-cli.core.js";

export const writeStderrPayload = (payload: TransportErrorPayload): void => writeStderrError(payload);
export function registerCliEntrypoint(
  argv: readonly string[],
  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
  force = false,
): void {
  if ((force || import.meta.path.includes("$bunfs")) && process.env["BUN_BE_BUN"] !== "1") {
    void runner(argv, process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}
export function readStdinText(): string | null {
  if (process.stdin.isTTY) return null;
  const text = readFileSync(0, "utf8").trim();
  return text.length > 0 ? text : null;
}
export async function* readStdinLines(): AsyncGenerator<string> {
  const decoder = createUtf8StreamDecoder();
  let buf = "";
  const stdinChunks: AsyncIterable<Uint8Array> = process.stdin;
  for await (const chunk of stdinChunks) {
    buf += decoder.decode(chunk);
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) yield line;
      idx = buf.indexOf("\n");
    }
  }
  const tail = buf.trim();
  if (tail.length > 0) yield tail;
}
export const isStdoutTty = (): boolean => Boolean(process.stdout.isTTY);
export const writeStderrLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

export function writePrimaryFrame(text: string): void {
  if (text.length > 0) process.stdout.write(`${text}\n`);
}

export function writeStderrError(payload: TransportErrorPayload): void {
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

export function resolveProgressFd(rawFd?: number): number | null {
  const candidate = rawFd !== undefined ? String(rawFd) : process.env["DYFFR_PROGRESS_FD"];
  if (candidate === undefined || candidate.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(candidate)) {
    throw new CliFlagError("INVALID_FLAG", `Invalid progress fd "${candidate}"`);
  }
  const fd = Number(candidate);
  if (!Number.isSafeInteger(fd) || fd <= 2) throw new CliFlagError("INVALID_FLAG", "Progress fd must be >= 3");
  try {
    fstatSync(fd);
  } catch {
    throw new CliFlagError("INVALID_FLAG", `Progress fd ${String(fd)} is not an open file descriptor`);
  }
  return fd;
}

export function writeProgressHeartbeat(event: TransportProgressEvent, options?: CliChannelOptions): void {
  const line = `${JSON.stringify({ ...event, trace_id: options?.traceParent })}\n`;
  const fd = options?.progressFd;
  if (fd !== undefined && fd > 2) {
    try {
      writeSync(fd, line);
    } catch {
      throw new CliFlagError("INVALID_FLAG", `Failed to write progress to fd ${String(fd)}`);
    }
    return;
  }
  process.stderr.write(line);
}
