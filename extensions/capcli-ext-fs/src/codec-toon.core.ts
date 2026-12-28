import { canonicalizeJcs, isArrayOf, isJcsObject, utf8Bytes } from "@capcli/protocol";
import type { JcsValue, SchemaNode } from "@capcli/protocol";
import type { CodecOptions } from "./codec-json.core.js";
import { assertValidValue, invalid, notPermitted } from "./codec.core.js";
import type { FsCodec } from "./codec.types.js";

export const TOON_HEADER = "#!toon/1";

const escapeCell = (text: string): string =>
  text.replaceAll("\\", "\\\\").replaceAll(",", "\\,").replaceAll("\n", "\\n").replaceAll("\r", "\\r");

function encodeCell(value: JcsValue | undefined): string {
  if (value === undefined) return "\\A";
  if (value === null) return "\\N";
  if (typeof value === "string") return escapeCell(value);
  if (typeof value === "number" || typeof value === "boolean") return canonicalizeJcs(value);
  return escapeCell(canonicalizeJcs(value));
}

export function toonCodec<Doc = unknown>(options: CodecOptions = {}): FsCodec<Doc> {
  const validate = options.validate;
  return {
    id: "toon",
    ext: "toon",
    mode: "ro",
    encode(input: Doc | readonly Doc[], schema: SchemaNode): Uint8Array {
      if (schema.kind !== "object") return invalid("toon encode requires an object schema");
      const columns = Object.keys(schema.properties);
      const rows: readonly unknown[] = isArrayOf<Doc>(input) ? input : [input];
      const lines = [TOON_HEADER, columns.map(escapeCell).join(",")];
      for (const row of rows) {
        const value = assertValidValue(schema, row, validate);
        if (!isJcsObject(value)) return invalid("toon rows must be objects");
        lines.push(columns.map((column) => encodeCell(value[column])).join(","));
      }
      return utf8Bytes(`${lines.join("\n")}\n`);
    },
    decode(): never {
      return notPermitted("toon is read-only");
    },
  };
}
