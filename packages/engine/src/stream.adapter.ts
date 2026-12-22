import { readCappedStream } from "@capcli/client";

export function readCappedStreamAdapter(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  onOverflow?: () => void,
): Promise<Uint8Array> {
  return readCappedStream(stream, maxBytes, label, onOverflow);
}
