interface TextEncoderLike {
  encode(input?: string): Uint8Array<ArrayBuffer>;
}

interface TextDecoderLike {
  decode(input?: Uint8Array, options?: { readonly stream?: boolean | undefined }): string;
}

declare const TextEncoder: { new (): TextEncoderLike };
declare const TextDecoder: {
  new (label?: string, options?: { readonly fatal?: boolean | undefined }): TextDecoderLike;
};

const UTF8_ENCODER: TextEncoderLike = new TextEncoder();
const UTF8_FATAL_DECODER: TextDecoderLike = new TextDecoder("utf-8", { fatal: true });
const UTF8_LOSSY_DECODER: TextDecoderLike = new TextDecoder();

export function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  return UTF8_ENCODER.encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_FATAL_DECODER.decode(bytes);
}

export function decodeUtf8Lossy(bytes: Uint8Array): string {
  return UTF8_LOSSY_DECODER.decode(bytes);
}

export interface Utf8StreamDecoder {
  readonly decode: (chunk?: Uint8Array) => string;
}

export function createUtf8StreamDecoder(): Utf8StreamDecoder {
  const decoder = new TextDecoder();
  return { decode: (chunk?: Uint8Array): string => decoder.decode(chunk, { stream: chunk !== undefined }) };
}
