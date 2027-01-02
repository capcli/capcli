import { fstatSync, readFileSync, writeSync } from "node:fs";
import { DiagCode, assertByteCapCore, concatBytes, createCapcliError, createUtf8StreamDecoder } from "@capcli/protocol";
interface CappedByteReader {
  readonly read: () => Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
  readonly cancel: () => Promise<unknown>;
}

export async function collectCappedBytes(
  reader: CappedByteReader,
  maxBytes: number,
  overflowMessage: string,
  onOverflow?: () => void,
): Promise<Uint8Array> {
  assertByteCapCore(maxBytes, "stream");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        onOverflow?.();
        throw createCapcliError({
          code: DiagCode.E_EGRESS_OVERFLOW,
          remedy: overflowMessage,
          culprit: "engine",
          measured: total,
          ceiling: maxBytes,
        });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return concatBytes(chunks);
}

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

export function stringWidth(text: string): number {
  return Bun.stringWidth(text);
}

export function stdinIsTty(): boolean {
  return process.stdin.isTTY === true;
}

export function stdoutIsTty(): boolean {
  return process.stdout.isTTY === true;
}

export function stderrIsTty(): boolean {
  return process.stderr.isTTY === true;
}

export function writeStdoutText(text: string): void {
  process.stdout.write(text);
}

export function writeStderrText(text: string): void {
  process.stderr.write(text);
}
