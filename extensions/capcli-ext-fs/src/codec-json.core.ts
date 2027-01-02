import { canonicalizeJcs, parseJcs } from "@capcli/protocol";
import { defineTextCodec, invalid } from "./codec.core.js";
import type { CodecOptions, FsCodec } from "./codec.core.js";

export function jsonCodec<Doc = unknown>(options: CodecOptions = {}): FsCodec<Doc> {
  const strict_canonical = options.strict_canonical === true;
  return defineTextCodec<Doc>(options, {
    id: "json",
    render: (value) => canonicalizeJcs(value),
    parse: (text) => {
      let parsed: unknown;
      try {
        parsed = parseJcs(text);
      } catch (error) {
        return invalid(`malformed JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (strict_canonical) {
        const body = text.endsWith("\n") ? text.slice(0, -1) : text;
        if (canonicalizeJcs(parsed) !== body) return invalid("JSON is not canonical JCS");
      }
      return parsed;
    },
  });
}
