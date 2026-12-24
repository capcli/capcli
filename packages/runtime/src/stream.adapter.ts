import { DiagCode, concatBytes, createCapcliError } from "@capcli/protocol";

export async function readCappedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  onOverflow?: () => void,
  opts?: { readonly overflowMessage?: string | undefined },
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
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
          remedy: opts?.overflowMessage ?? `${label} exceeded ${maxBytes} bytes`,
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
