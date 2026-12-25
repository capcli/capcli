import { fstatSync, readFileSync, writeSync } from "node:fs";
import { collectCappedBytes, createUtf8StreamDecoder } from "@capcli/protocol";

export async function readCappedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  onOverflow?: () => void,
  opts?: { readonly overflowMessage?: string | undefined },
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array();
  return collectCappedBytes(stream.getReader(), maxBytes, opts?.overflowMessage ?? `${label} exceeded ${maxBytes} bytes`, onOverflow);
}

/** Read an inherited fd (e.g. stdin fd 0) to EOF as UTF-8 text. */
export function readFdText(fd: number): string {
  return readFileSync(fd, "utf8");
}

export function writeFdText(fd: number, text: string): void {
  writeSync(fd, text);
}

export function fdIsOpen(fd: number): boolean {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Async stdin line stream for interactive stdio protocols (blocking
 * `readFdText(0)` would deadlock them). Yields trimmed non-empty lines;
 * a trailing partial line is yielded at EOF.
 */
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
