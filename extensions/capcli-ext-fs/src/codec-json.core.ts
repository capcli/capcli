import { canonicalizeJcs, parseJcs, utf8Bytes } from "@capcli/protocol";
import type { SchemaNode } from "@capcli/protocol";
import { assertValidValue, checkedDoc, decodeUtf8OrInvalid, invalid } from "./codec.core.js";
import type { FsCodec, SchemaValidator } from "./codec.types.js";

export interface CodecOptions {
  readonly validate?: SchemaValidator | undefined;
}

export function jsonCodec<Doc = unknown>(options: CodecOptions = {}): FsCodec<Doc> {
  const validate = options.validate;
  return {
    id: "json",
    ext: "json",
    mode: "rw",
    encode(input: Doc | readonly Doc[], schema: SchemaNode): Uint8Array {
      const value = assertValidValue(schema, input, validate);
      return utf8Bytes(`${canonicalizeJcs(value)}\n`);
    },
    decode(bytes: Uint8Array, schema: SchemaNode): Doc {
      const text = decodeUtf8OrInvalid(bytes);
      const body = text.endsWith("\n") ? text.slice(0, -1) : text;
      let parsed: unknown;
      try {
        parsed = parseJcs(body);
      } catch (error) {
        return invalid(`malformed JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (canonicalizeJcs(parsed) !== body) return invalid("JSON is not canonical JCS");
      return checkedDoc<Doc>(assertValidValue(schema, parsed, validate));
    },
  };
}
